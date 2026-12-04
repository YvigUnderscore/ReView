// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OperationId, ProjectIntent } from '@review/contracts';
import type {
  AfterCommitEffect,
  AnyOperation,
  Caller,
  EmittedEvent,
  Operation,
  OperationContext,
} from './define-operation.js';
import { OperationError, unauthenticated, validationFailed } from './errors.js';

/**
 * What the registry needs from the application that hosts it. The core server and the desktop's
 * local core-server each provide one; operations never see it.
 */
export interface OperationHost<Tx> {
  /**
   * Opens one transaction on one connection, runs `work` in it and commits, or rolls back when
   * `work` throws. Everything an operation does, its event included, happens inside.
   */
  transaction: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;
  /** Does a token carrying `granted` hold `required`? (Legacy and `admin` scopes are the host's.) */
  hasScope: (granted: readonly string[], required: string) => boolean;
  /** Throws the host's own refusal (404 or 403) unless the caller's role on the project carries `intent`. */
  assertProjectAccess: (caller: Caller, projectId: number, intent: ProjectIntent) => Promise<void>;
  /** Writes an emitted event to the event log, in the operation's transaction. */
  appendEvent: (tx: Tx, event: EmittedEvent) => Promise<void>;
  /** Told when an effect queued with `afterCommit` throws; the operation's answer is unaffected. */
  afterCommitFailed: (error: unknown, operationId: OperationId) => void;
}

/** The effects a run queued, each with the operation that queued it. */
type QueuedEffects = { operationId: OperationId; effect: AfterCommitEffect }[];

/** Nested runs (an operation, or a plugin hook, calling another operation) stop at this depth. */
export const MAX_OPERATION_DEPTH = 4;

/**
 * Runs an operation for a caller: token scope, input validation, access, then the handler, its output
 * check and its event, all in one transaction. `rawInput` is untrusted (a request's params, query and
 * body merged); only the parsed input reaches the handler. Effects queued with `afterCommit` run
 * once the transaction has committed.
 */
export async function runOperation<Tx, I, O, E>(
  host: OperationHost<Tx>,
  operation: Operation<Tx, I, O, E>,
  rawInput: unknown,
  caller: Caller | null,
): Promise<O> {
  if (caller === null) throw unauthenticated();
  const effects: QueuedEffects = [];
  const output = await host.transaction((tx) => execute(host, operation, rawInput, caller, tx, 1, effects));
  for (const { operationId, effect } of effects) {
    try {
      await effect();
    } catch (error) {
      host.afterCommitFailed(error, operationId);
    }
  }
  return output;
}

async function execute<Tx, I, O, E>(
  host: OperationHost<Tx>,
  operation: Operation<Tx, I, O, E>,
  rawInput: unknown,
  caller: Caller,
  tx: Tx,
  depth: number,
  effects: QueuedEffects,
): Promise<O> {
  const { id } = operation;
  if (depth > MAX_OPERATION_DEPTH) {
    throw new OperationError(
      500,
      'OPERATION_DEPTH',
      `Operation "${id}" nested deeper than ${String(MAX_OPERATION_DEPTH)}`,
    );
  }
  // Scope before anything else: a token without it learns nothing about the input or the target.
  if (caller.apiToken && !host.hasScope(caller.apiToken.scopes, operation.scope)) {
    throw new OperationError(403, 'SCOPE_REQUIRED', `Scope « ${operation.scope} » is required`);
  }
  const parsed = operation.input.safeParse(rawInput);
  if (!parsed.success) throw validationFailed(parsed.error.issues);
  const input = parsed.data;
  await assertAccess(host, operation, input, caller, tx);

  let event: EmittedEvent | undefined;
  const emit = (payload: unknown): void => {
    const declared = operation.emits;
    if (declared === undefined) {
      throw new OperationError(
        500,
        'EVENT_UNDECLARED',
        `Operation "${id}" emitted an event it does not declare`,
      );
    }
    if (event !== undefined) throw new OperationError(500, 'EVENT_TWICE', `Operation "${id}" emitted twice`);
    const checked = declared.payload.safeParse(payload);
    if (!checked.success) {
      throw new OperationError(500, 'EVENT_INVALID', `Operation "${id}" emitted a malformed event`);
    }
    event = { type: declared.type, payload: checked.data, operationId: id, actorUserId: caller.userId };
  };
  const run = <I2, O2, E2>(nested: Operation<Tx, I2, O2, E2>, nestedInput: unknown): Promise<O2> =>
    execute(host, nested, nestedInput, caller, tx, depth + 1, effects);
  const afterCommit = (effect: AfterCommitEffect): void => {
    effects.push({ operationId: id, effect });
  };
  // `emit` is typed `never` for an operation that declares no event; at run time it refuses instead.
  const context = { operationId: id, input, caller, tx, emit, run, afterCommit } as OperationContext<
    Tx,
    I,
    E
  >;

  const result = await operation.handler(context);
  const output = operation.output.safeParse(result);
  if (!output.success) {
    throw new OperationError(500, 'OUTPUT_INVALID', `Operation "${id}" answered outside its declared output`);
  }
  // Last, just before the transaction commits: the event log's lock is held from here to the commit.
  if (event !== undefined) await host.appendEvent(tx, event);
  return output.data;
}

async function assertAccess<Tx>(
  host: OperationHost<Tx>,
  operation: AnyOperation<Tx>,
  input: unknown,
  caller: Caller,
  tx: Tx,
): Promise<void> {
  const { access } = operation;
  switch (access.kind) {
    case 'signedIn':
      return;
    case 'role':
      if (!access.roles.includes(caller.role)) {
        throw new OperationError(403, 'FORBIDDEN', 'Access denied: insufficient privileges');
      }
      return;
    case 'project': {
      const projectId = await access.project(input, tx);
      if (projectId === null) throw new OperationError(404, 'NOT_FOUND', 'Resource not found');
      const confinedTo = caller.apiToken?.projectId;
      if (confinedTo !== undefined && confinedTo !== projectId) {
        throw new OperationError(403, 'TOKEN_PROJECT_SCOPE', 'This token is scoped to another project');
      }
      await host.assertProjectAccess(caller, projectId, access.intent);
      return;
    }
  }
}
