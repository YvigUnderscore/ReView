// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EventType, OperationFlags, OperationId, ProjectIntent, RestBinding } from '@review/contracts';
import { isEventType, isOperationId } from '@review/contracts';
import type { z } from 'zod';

/**
 * Who runs an operation. A person signed in has a role and no token; an API token narrows what its
 * holder may do (scopes, one project) and never widens it.
 */
export interface Caller {
  userId: number;
  /** Global role (`ADMIN`, `SUPERVISOR`, `ARTIST`, ...), as the host names it. */
  role: string;
  apiToken?: {
    scopes: readonly string[];
    /** Set when the token is confined to one project. */
    projectId?: number;
  };
}

/**
 * Who may run the operation, besides holding its token scope:
 *  - `project`: the caller's effective role on the project the input points at carries `intent`;
 *    `project` resolves that project inside the transaction (`null`: the target does not exist → 404);
 *  - `role`: the caller's global role is one of `roles`;
 *  - `signedIn`: any signed-in caller; the handler reads only what belongs to `caller`.
 */
export type OperationAccess<Tx, I> =
  | {
      kind: 'project';
      intent: ProjectIntent;
      project: (input: I, tx: Tx) => Promise<number | null>;
    }
  | { kind: 'role'; roles: readonly [string, ...string[]] }
  | { kind: 'signedIn' };

/** The event an operation writes to the event log, in its own transaction. */
export interface EventDeclaration<E> {
  type: EventType;
  payload: z.ZodType<E>;
}

/** An event as the handler emitted it, validated, waiting for the event log. */
export interface EmittedEvent {
  type: EventType;
  payload: unknown;
  operationId: OperationId;
  actorUserId: number;
}

/** What an operation's handler is given. */
export interface OperationContext<Tx, I, E> {
  readonly operationId: OperationId;
  readonly input: I;
  readonly caller: Caller;
  /** The transaction the registry opened; every read and write of the operation goes through it. */
  readonly tx: Tx;
  /** Records the declared event; at most once per run. Written when the handler returns. */
  emit: [E] extends [never] ? never : (payload: E) => void;
  /**
   * Runs another operation in the same transaction, as the same caller (access checked again).
   * Its event is its own.
   */
  run: <I2, O2, E2>(operation: Operation<Tx, I2, O2, E2>, input: unknown) => Promise<O2>;
  /**
   * Queues a side effect for after the commit: sockets, notifications, webhooks, queued jobs, audit
   * lines. Effects run in the order queued, nested operations' included, once the transaction has
   * committed, and never when it rolls back. A failing effect is reported to the host, not to the
   * caller: the change itself is committed.
   */
  afterCommit: (effect: AfterCommitEffect) => void;
}

/** A side effect an operation queues for after its transaction commits. */
export type AfterCommitEffect = () => Promise<void> | void;

export interface OperationDeclaration<Tx, I, O, E> {
  id: OperationId;
  /** One line, shown in the API reference, the MCP tool list and the automation node picker. */
  summary: string;
  input: z.ZodType<I>;
  output: z.ZodType<O>;
  /** Token scope the operation needs (`versions:write`); a person's session has no scopes. */
  scope: string;
  access: OperationAccess<Tx, I>;
  flags: OperationFlags;
  /** Absent only for a read: every write records what it changed. */
  emits?: EventDeclaration<E>;
  rest: RestBinding;
  handler: (context: OperationContext<Tx, I, E>) => Promise<O>;
}

/** A declared operation. Frozen: the registry and every surface read the same object. */
export type Operation<Tx, I, O, E> = Readonly<OperationDeclaration<Tx, I, O, E>>;

/** Any operation of a host's transaction type, for lists and registries. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry stores operations of every input/output shape; each one validates its own.
export type AnyOperation<Tx> = Operation<Tx, any, any, any>;

/** Raised at declaration time: a malformed declaration never reaches a registry. */
export class OperationDeclarationError extends Error {
  override readonly name = 'OperationDeclarationError';
}

/**
 * Declares an operation for a host's transaction type. Curried so the host fixes `Tx` once
 * (`const defineCoreOperation = operationDefiner<CoreTx>()`) and each declaration infers the rest.
 */
export function operationDefiner<Tx>() {
  return <I, O, E = never>(declaration: OperationDeclaration<Tx, I, O, E>): Operation<Tx, I, O, E> => {
    checkDeclaration(declaration);
    return Object.freeze({ ...declaration });
  };
}

function checkDeclaration<Tx, I, O, E>(declaration: OperationDeclaration<Tx, I, O, E>): void {
  const { id, flags, emits, rest } = declaration;
  const fail = (reason: string): never => {
    throw new OperationDeclarationError(`Operation "${id}": ${reason}`);
  };
  if (!isOperationId(id)) fail('the id must read "domain.verbNoun" (lower camel segments, dot separated)');
  if (declaration.summary.trim() === '') fail('a summary is required');
  if (declaration.scope.trim() === '') fail('a token scope is required');
  if (flags.readOnly && flags.destructive) fail('a read-only operation cannot be destructive');
  if (flags.readOnly && emits) fail('a read-only operation emits no event');
  if (!flags.readOnly && !emits) fail('a write declares the event it emits');
  if (emits && !isEventType(emits.type))
    fail(`event type "${String(emits.type)}" must read "domain.pastTense"`);
  if (!rest.path.startsWith('/')) fail('the REST path must be absolute');
  // GET is cached, prefetched and retried by every layer between the client and the server.
  if ((rest.method === 'GET') !== flags.readOnly) fail('GET is for reads, and reads use GET');
  if (declaration.access.kind === 'role' && declaration.access.roles.length === 0) {
    fail('a role access lists at least one role');
  }
}
