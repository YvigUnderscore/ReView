// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OperationDeclarationError } from './define-operation.js';
import {
  defineFake,
  type FakeTx,
  purgeNotes,
  readNote,
  renameNote,
  SCOPES,
  EVENTS,
} from './fake-notes.test-support.js';
import { OperationRegistry, restRouteKey } from './registry.js';
import { eventTypeCoverageProblems, surfaceCoverageProblems } from './surfaces.js';

const base = {
  summary: 'Touch a note',
  input: z.object({}),
  output: z.object({}),
  scope: 'notes:write',
  access: { kind: 'signedIn' as const },
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: { type: 'note.touched' as const, payload: z.object({}) },
  rest: { method: 'POST' as const, path: '/api/notes/touch' },
  handler: () => Promise.resolve({}),
};

describe('operation declaration', () => {
  it('accepts a well-formed declaration and freezes it', () => {
    const touch = defineFake({ ...base, id: 'note.touch' });
    expect(Object.isFrozen(touch)).toBe(true);
  });

  it.each([
    ['an id without a domain', { id: 'touch' }, /domain\.verbNoun/],
    ['an id in snake case', { id: 'note.touch_all' }, /domain\.verbNoun/],
    ['an empty summary', { id: 'note.touch', summary: ' ' }, /summary/],
    ['an empty scope', { id: 'note.touch', scope: '' }, /scope/],
    [
      'a destructive read',
      { id: 'note.touch', flags: { readOnly: true, destructive: true, idempotent: true } },
      /cannot be destructive/,
    ],
    ['a write without an event', { id: 'note.touch', emits: undefined }, /declares the event/],
    [
      'a malformed event type',
      { id: 'note.touch', emits: { type: 'touched', payload: z.object({}) } },
      /pastTense/,
    ],
    ['a relative REST path', { id: 'note.touch', rest: { method: 'POST', path: 'api/notes' } }, /absolute/],
    ['a write on GET', { id: 'note.touch', rest: { method: 'GET', path: '/api/notes' } }, /GET is for reads/],
  ])('refuses %s', (_name, override, message) => {
    // The overrides are deliberately malformed: the point is the run-time refusal.
    const declaration = { ...base, ...override } as Parameters<typeof defineFake>[0];
    expect(() => defineFake(declaration)).toThrow(message);
  });

  it('refuses a read that emits an event', () => {
    const declaration = {
      ...base,
      id: 'note.peek',
      flags: { readOnly: true, destructive: false, idempotent: true },
      rest: { method: 'GET', path: '/api/notes/peek' },
    } as Parameters<typeof defineFake>[0];
    expect(() => defineFake(declaration)).toThrow(/emits no event/);
  });

  it('refuses a role access without roles', () => {
    const declaration = {
      ...base,
      id: 'note.touch',
      access: { kind: 'role', roles: [] },
    } as unknown as Parameters<typeof defineFake>[0];
    expect(() => defineFake(declaration)).toThrow(/at least one role/);
  });
});

describe('operation registry', () => {
  it('lists operations in registration order and finds them by id', () => {
    const registry = new OperationRegistry<FakeTx>({ knownScopes: SCOPES, knownEventTypes: EVENTS }).register(
      renameNote,
      readNote,
    );
    expect(registry.list().map((operation) => operation.id)).toEqual(['note.rename', 'note.read']);
    expect(registry.get('note.read')).toBe(readNote);
    expect(registry.get('note.missing')).toBeUndefined();
  });

  it('refuses the same id twice', () => {
    const registry = new OperationRegistry<FakeTx>({ knownScopes: SCOPES, knownEventTypes: EVENTS }).register(
      renameNote,
    );
    expect(() => registry.register(renameNote)).toThrow(OperationDeclarationError);
  });

  it('refuses a scope no token can hold', () => {
    const registry = new OperationRegistry<FakeTx>({ knownScopes: ['notes:read'], knownEventTypes: EVENTS });
    expect(() => registry.register(renameNote)).toThrow(/unknown token scope "notes:write"/);
  });

  it('refuses an event type missing from the event registry', () => {
    const registry = new OperationRegistry<FakeTx>({
      knownScopes: SCOPES,
      knownEventTypes: ['note.touched'],
    });
    expect(() => registry.register(renameNote)).toThrow(
      /event type "note.renamed" is not in the event registry/,
    );
  });

  it('refuses two operations on one route, whatever their parameter names', () => {
    const twin = defineFake({
      ...base,
      id: 'note.retitle',
      rest: { method: 'PATCH', path: '/api/notes/:noteId/title' },
    });
    const registry = new OperationRegistry<FakeTx>({ knownScopes: SCOPES, knownEventTypes: EVENTS }).register(
      renameNote,
    );
    expect(() => registry.register(twin)).toThrow(/already served by "note.rename"/);
  });

  it('keys routes by method and parameter-free path', () => {
    expect(restRouteKey(renameNote)).toBe('PATCH /api/notes/:/title');
  });
});

describe('surface coverage', () => {
  const registry = new OperationRegistry<FakeTx>({ knownScopes: SCOPES, knownEventTypes: EVENTS }).register(
    renameNote,
    purgeNotes,
  );

  it('holds when every operation has its route and every route its operation', () => {
    const routes = registry.list().map((operation) => ({ operationId: operation.id, ...operation.rest }));
    expect(surfaceCoverageProblems(registry, routes)).toEqual([]);
  });

  it('names an operation without a route, a misplaced route and an orphan route', () => {
    const problems = surfaceCoverageProblems(registry, [
      { operationId: 'note.rename', method: 'PUT', path: '/api/notes/:id/title' },
      { operationId: 'note.gone', method: 'GET', path: '/api/gone' },
    ]);
    expect(problems).toEqual([
      'operation "note.rename" is served at PUT /api/notes/:id/title, not where it declares',
      'operation "note.purgeAll" has no REST route',
      'REST route GET /api/gone serves no registered operation',
    ]);
  });
});

describe('event type coverage', () => {
  const registry = new OperationRegistry<FakeTx>({ knownScopes: SCOPES, knownEventTypes: EVENTS }).register(
    renameNote,
    readNote,
  );

  it('names a declared event type that nothing emits', () => {
    expect(eventTypeCoverageProblems(registry, EVENTS)).toEqual([
      'event type "note.allPurged" is declared but nothing emits it',
      'event type "note.touched" is declared but nothing emits it',
    ]);
  });

  it('accepts a type emitted outside the operations, when named', () => {
    expect(eventTypeCoverageProblems(registry, EVENTS, ['note.allPurged', 'note.touched'])).toEqual([]);
  });
});
