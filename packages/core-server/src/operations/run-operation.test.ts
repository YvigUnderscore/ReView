// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Caller } from './define-operation.js';
import { OperationError } from './errors.js';
import {
  ADMIN,
  ARTIST,
  defineFake,
  fakeHost,
  purgeNotes,
  readNote,
  renameNote,
  whoAmI,
} from './fake-notes.test-support.js';
import { MAX_OPERATION_DEPTH, runOperation } from './run-operation.js';

/** The refusal a run ends with, or a failure when it succeeds. */
async function refusal(run: Promise<unknown>): Promise<OperationError> {
  const error: unknown = await run.then(
    () => new Error('expected a refusal'),
    (reason: unknown) => reason,
  );
  if (!(error instanceof OperationError)) throw error;
  return error;
}

describe('runOperation', () => {
  it('runs the handler in one transaction, writes its event there, and commits', async () => {
    const host = fakeHost();
    const output = await runOperation(host, renameNote, { id: '1', title: 'Plate' }, ARTIST);
    expect(output).toEqual({ id: 1, title: 'Plate' });
    expect(host.transactions).toHaveLength(1);
    expect(host.transactions[0]).toEqual({
      writes: ['rename 1 Plate', 'event note.renamed'],
      state: 'committed',
    });
    expect(host.events).toEqual([
      {
        type: 'note.renamed',
        payload: { id: 1, title: 'Plate' },
        operationId: 'note.rename',
        actorUserId: 11,
      },
    ]);
  });

  it('refuses a missing caller before opening a transaction', async () => {
    const host = fakeHost();
    const error = await refusal(runOperation(host, renameNote, { id: 1, title: 'x' }, null));
    expect([error.status, error.code]).toEqual([401, 'UNAUTHENTICATED']);
    expect(host.transactions).toEqual([]);
  });

  it('answers V2-shaped field errors for a bad input', async () => {
    const error = await refusal(runOperation(fakeHost(), renameNote, { id: 'abc', title: '' }, ARTIST));
    expect([error.status, error.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(Object.keys(error.details?.['details'] as object)).toEqual(['id', 'title']);
  });

  it('checks a token scope before reading the input', async () => {
    const token: Caller = { ...ARTIST, apiToken: { scopes: ['notes:read'] } };
    const error = await refusal(runOperation(fakeHost(), renameNote, { id: 'not a number' }, token));
    expect([error.status, error.code]).toEqual([403, 'SCOPE_REQUIRED']);
  });

  it('lets a session through without scopes, and a token with the scope', async () => {
    const token: Caller = { ...ARTIST, apiToken: { scopes: ['notes:write'] } };
    await expect(runOperation(fakeHost(), renameNote, { id: 1, title: 'a' }, token)).resolves.toBeDefined();
  });

  it('answers 404 when the target does not exist', async () => {
    const error = await refusal(runOperation(fakeHost(), readNote, { id: 99 }, ARTIST));
    expect([error.status, error.code]).toEqual([404, 'NOT_FOUND']);
  });

  it('keeps a confined token inside its project', async () => {
    const token: Caller = { ...ADMIN, apiToken: { scopes: ['admin'], projectId: 7 } };
    const error = await refusal(runOperation(fakeHost(), readNote, { id: 2 }, token));
    expect([error.status, error.code]).toEqual([403, 'TOKEN_PROJECT_SCOPE']);
    await expect(runOperation(fakeHost(), readNote, { id: 1 }, token)).resolves.toEqual({ id: 1 });
  });

  it("hands the project check to the host, with the operation's intent", async () => {
    const reader: Caller = { userId: 12, role: 'ARTIST' };
    await expect(runOperation(fakeHost(), readNote, { id: 1 }, reader)).resolves.toEqual({ id: 1 });
    const error = await refusal(runOperation(fakeHost(), renameNote, { id: 1, title: 'x' }, reader));
    expect(error.code).toBe('ROLE_FORBIDDEN');
    const stranger = await refusal(runOperation(fakeHost(), readNote, { id: 2 }, ARTIST));
    expect(stranger.code).toBe('FORBIDDEN');
  });

  it('checks a global role', async () => {
    const error = await refusal(runOperation(fakeHost(), purgeNotes, {}, ARTIST));
    expect([error.status, error.code]).toEqual([403, 'FORBIDDEN']);
    await expect(runOperation(fakeHost(), purgeNotes, {}, ADMIN)).resolves.toEqual({ purged: 2 });
  });

  it('lets any signed-in caller run a signedIn operation', async () => {
    await expect(runOperation(fakeHost(), whoAmI, {}, ARTIST)).resolves.toEqual({ userId: 11 });
  });

  it('rolls back and writes no event when the handler throws after emitting', async () => {
    const failing = defineFake({
      ...renameNote,
      id: 'note.renameThenFail',
      rest: { method: 'POST', path: '/api/fail' },
      handler: ({ input, tx, emit }) => {
        tx.writes.push('half');
        emit({ id: input.id, title: input.title });
        return Promise.reject(new Error('disk full'));
      },
    });
    const host = fakeHost();
    await expect(runOperation(host, failing, { id: 1, title: 'x' }, ARTIST)).rejects.toThrow('disk full');
    expect(host.transactions[0]?.state).toBe('rolledBack');
    expect(host.events).toEqual([]);
  });

  it.each([
    [
      'an output outside its schema',
      'OUTPUT_INVALID',
      { emitTwice: false, payload: { id: 1, title: 'x' }, output: { id: 'one' } },
    ],
    [
      'an event outside its schema',
      'EVENT_INVALID',
      { emitTwice: false, payload: { id: 'one' }, output: { id: 1, title: 'x' } },
    ],
    [
      'two events',
      'EVENT_TWICE',
      { emitTwice: true, payload: { id: 1, title: 'x' }, output: { id: 1, title: 'x' } },
    ],
  ])('fails with a server error on %s', async (_name, code, behaviour) => {
    const broken = defineFake({
      ...renameNote,
      id: 'note.misbehave',
      rest: { method: 'POST', path: '/api/misbehave' },
      handler: ({ emit }) => {
        // Deliberately outside the declared types: the registry must catch it at run time.
        const loose = emit as (payload: unknown) => void;
        loose(behaviour.payload);
        if (behaviour.emitTwice) loose(behaviour.payload);
        return Promise.resolve(behaviour.output as { id: number; title: string });
      },
    });
    const host = fakeHost();
    const error = await refusal(runOperation(host, broken, { id: 1, title: 'x' }, ARTIST));
    expect([error.status, error.code]).toEqual([500, code]);
    expect(host.transactions[0]?.state).toBe('rolledBack');
  });

  it('refuses an event from an operation that declares none', async () => {
    const sneaky = defineFake({
      ...readNote,
      id: 'note.sneak',
      rest: { method: 'GET', path: '/api/sneak' },
      handler: ({ input, emit }) => {
        (emit as (payload: unknown) => void)({});
        return Promise.resolve({ id: input.id });
      },
    });
    const error = await refusal(runOperation(fakeHost(), sneaky, { id: 1 }, ARTIST));
    expect(error.code).toBe('EVENT_UNDECLARED');
  });

  it('runs a nested operation in the same transaction, access checked again, events in order', async () => {
    const renameTwice = defineFake({
      ...renameNote,
      id: 'note.renameTwice',
      rest: { method: 'POST', path: '/api/notes/:id/twice' },
      handler: async ({ input, tx, emit, run }) => {
        await run(renameNote, { id: input.id, title: `${input.title}-a` });
        tx.writes.push('outer');
        emit({ id: input.id, title: input.title });
        return { id: input.id, title: input.title };
      },
    });
    const host = fakeHost();
    await runOperation(host, renameTwice, { id: 1, title: 'b' }, ARTIST);
    expect(host.transactions).toHaveLength(1);
    expect(host.transactions[0]?.writes).toEqual([
      'rename 1 b-a',
      'event note.renamed',
      'outer',
      'event note.renamed',
    ]);

    const reader: Caller = { userId: 12, role: 'ARTIST' };
    const readerError = await refusal(runOperation(fakeHost(), renameTwice, { id: 1, title: 'b' }, reader));
    expect(readerError.code).toBe('ROLE_FORBIDDEN');
  });

  it('runs effects queued with afterCommit after the commit, nested ones included, in order', async () => {
    const seen: string[] = [];
    let host = fakeHost();
    const touchInner = defineFake({
      ...renameNote,
      id: 'note.touchInner',
      rest: { method: 'POST', path: '/api/inner' },
      handler: ({ input, emit, afterCommit }) => {
        afterCommit(() => {
          seen.push(`inner after ${String(host.transactions[0]?.state)}`);
        });
        emit({ id: input.id, title: input.title });
        return Promise.resolve({ id: input.id, title: input.title });
      },
    });
    const outer = defineFake({
      ...renameNote,
      id: 'note.touchOuter',
      rest: { method: 'POST', path: '/api/outer' },
      handler: async ({ input, run, emit, afterCommit }) => {
        afterCommit(() => {
          seen.push('outer first');
        });
        await run(touchInner, input);
        afterCommit(async () => {
          await Promise.resolve();
          seen.push('outer last');
        });
        seen.push('handler done');
        emit({ id: input.id, title: input.title });
        return { id: input.id, title: input.title };
      },
    });
    host = fakeHost();
    await runOperation(host, outer, { id: 1, title: 'x' }, ARTIST);
    expect(seen).toEqual(['handler done', 'outer first', 'inner after committed', 'outer last']);
  });

  it('drops queued effects when the transaction rolls back', async () => {
    const seen: string[] = [];
    const failing = defineFake({
      ...renameNote,
      id: 'note.queueThenFail',
      rest: { method: 'POST', path: '/api/queue-fail' },
      handler: ({ afterCommit }) => {
        afterCommit(() => {
          seen.push('ran');
        });
        return Promise.reject(new Error('disk full'));
      },
    });
    await expect(runOperation(fakeHost(), failing, { id: 1, title: 'x' }, ARTIST)).rejects.toThrow(
      'disk full',
    );
    expect(seen).toEqual([]);
  });

  it('reports a failing effect to the host, runs the next ones, and still answers', async () => {
    const seen: string[] = [];
    const host = fakeHost();
    const flaky = defineFake({
      ...renameNote,
      id: 'note.flakyEffects',
      rest: { method: 'POST', path: '/api/flaky' },
      handler: ({ input, emit, afterCommit }) => {
        afterCommit(() => Promise.reject(new Error('socket down')));
        afterCommit(() => {
          seen.push('next');
        });
        emit({ id: input.id, title: input.title });
        return Promise.resolve({ id: input.id, title: input.title });
      },
    });
    await expect(runOperation(host, flaky, { id: 1, title: 'x' }, ARTIST)).resolves.toEqual({
      id: 1,
      title: 'x',
    });
    expect(seen).toEqual(['next']);
    expect(host.failedEffects).toEqual([
      { error: new Error('socket down'), operationId: 'note.flakyEffects' },
    ]);
  });

  it(`stops nesting past ${String(MAX_OPERATION_DEPTH)} levels`, async () => {
    const recurse = defineFake({
      id: 'note.recurse',
      summary: 'Recurse',
      input: z.object({}),
      output: z.object({}),
      scope: 'notes:read',
      access: { kind: 'signedIn' },
      flags: { readOnly: true, destructive: false, idempotent: true },
      rest: { method: 'GET', path: '/api/recurse' },
      handler: async ({ run }): Promise<Record<string, never>> => run(recurse, {}),
    });
    const error = await refusal(runOperation(fakeHost(), recurse, {}, ARTIST));
    expect(error.code).toBe('OPERATION_DEPTH');
  });
});
