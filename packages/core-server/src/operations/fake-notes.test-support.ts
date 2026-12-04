// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from 'zod';
import type { Caller, EmittedEvent } from './define-operation.js';
import { operationDefiner } from './define-operation.js';
import { OperationError } from './errors.js';
import type { OperationHost } from './run-operation.js';

/** A transaction that records what ran in it, and whether it committed. */
export interface FakeTx {
  readonly writes: string[];
  state: 'open' | 'committed' | 'rolledBack';
}

export const SCOPES = ['notes:read', 'notes:write', 'admin'] as const;

export const EVENTS = ['note.renamed', 'note.allPurged', 'note.touched'] as const;

export const defineFake = operationDefiner<FakeTx>();

/** Project 7 exists; note 1 lives in it, note 2 in project 8; anything else is missing. */
export const NOTE_PROJECT: Readonly<Record<number, number>> = { 1: 7, 2: 8 };

export const renameNote = defineFake({
  id: 'note.rename',
  summary: 'Rename a note',
  input: z.object({ id: z.coerce.number().int().positive(), title: z.string().min(1) }),
  output: z.object({ id: z.number(), title: z.string() }),
  scope: 'notes:write',
  access: {
    kind: 'project',
    intent: 'write',
    project: (input) => Promise.resolve(NOTE_PROJECT[input.id] ?? null),
  },
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: { type: 'note.renamed', payload: z.object({ id: z.number(), title: z.string() }) },
  rest: { method: 'PATCH', path: '/api/notes/:id/title' },
  handler: ({ input, tx, emit }) => {
    tx.writes.push(`rename ${String(input.id)} ${input.title}`);
    emit({ id: input.id, title: input.title });
    return Promise.resolve({ id: input.id, title: input.title });
  },
});

export const readNote = defineFake({
  id: 'note.read',
  summary: 'Read a note',
  input: z.object({ id: z.coerce.number().int().positive() }),
  output: z.object({ id: z.number() }),
  scope: 'notes:read',
  access: {
    kind: 'project',
    intent: 'read',
    project: (input) => Promise.resolve(NOTE_PROJECT[input.id] ?? null),
  },
  flags: { readOnly: true, destructive: false, idempotent: true },
  rest: { method: 'GET', path: '/api/notes/:id' },
  handler: ({ input }) => Promise.resolve({ id: input.id }),
});

export const purgeNotes = defineFake({
  id: 'note.purgeAll',
  summary: 'Purge every note',
  input: z.object({}),
  output: z.object({ purged: z.number() }),
  scope: 'admin',
  access: { kind: 'role', roles: ['ADMIN'] },
  flags: { readOnly: false, destructive: true, idempotent: true },
  emits: { type: 'note.allPurged', payload: z.object({ purged: z.number() }) },
  rest: { method: 'DELETE', path: '/api/notes' },
  handler: ({ tx, emit }) => {
    tx.writes.push('purge');
    emit({ purged: 2 });
    return Promise.resolve({ purged: 2 });
  },
});

export const whoAmI = defineFake({
  id: 'session.readSelf',
  summary: 'Read the caller',
  input: z.object({}),
  output: z.object({ userId: z.number() }),
  scope: 'notes:read',
  access: { kind: 'signedIn' },
  flags: { readOnly: true, destructive: false, idempotent: true },
  rest: { method: 'GET', path: '/api/self' },
  handler: ({ caller }) => Promise.resolve({ userId: caller.userId }),
});

export const ARTIST: Caller = { userId: 11, role: 'ARTIST' };
export const ADMIN: Caller = { userId: 1, role: 'ADMIN' };

/** Members of project 7: user 11 writes, user 12 only reads. Project 8 has no member. */
const ROLES: Readonly<Record<string, 'read' | 'write'>> = { '7:11': 'write', '7:12': 'read' };

export interface FakeHost extends OperationHost<FakeTx> {
  readonly transactions: FakeTx[];
  readonly events: EmittedEvent[];
  /** Effects that threw after the commit, with the operation that queued them. */
  readonly failedEffects: { error: unknown; operationId: string }[];
}

export function fakeHost(): FakeHost {
  const transactions: FakeTx[] = [];
  const events: EmittedEvent[] = [];
  const failedEffects: { error: unknown; operationId: string }[] = [];
  return {
    transactions,
    events,
    failedEffects,
    async transaction(work) {
      const tx: FakeTx = { writes: [], state: 'open' };
      transactions.push(tx);
      try {
        const result = await work(tx);
        tx.state = 'committed';
        return result;
      } catch (error) {
        tx.state = 'rolledBack';
        throw error;
      }
    },
    hasScope: (granted, required) => granted.includes(required) || granted.includes('admin'),
    assertProjectAccess: (caller, projectId, intent) => {
      if (caller.role === 'ADMIN') return Promise.resolve();
      const held = ROLES[`${String(projectId)}:${String(caller.userId)}`];
      if (held === undefined) return Promise.reject(new OperationError(403, 'FORBIDDEN', 'No access'));
      if (intent !== 'read' && held !== 'write') {
        return Promise.reject(new OperationError(403, 'ROLE_FORBIDDEN', 'Role too low'));
      }
      return Promise.resolve();
    },
    appendEvent: (tx, event) => {
      tx.writes.push(`event ${event.type}`);
      events.push(event);
      return Promise.resolve();
    },
    afterCommitFailed: (error, operationId) => {
      failedEffects.push({ error, operationId });
    },
  };
}
