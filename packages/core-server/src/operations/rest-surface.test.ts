// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { Caller } from './define-operation.js';
import {
  ADMIN,
  ARTIST,
  fakeHost,
  type FakeTx,
  purgeNotes,
  readNote,
  renameNote,
  SCOPES,
  EVENTS,
} from './fake-notes.test-support.js';
import { OperationRegistry } from './registry.js';
import { registerRestSurface, type RestAuthenticator } from './rest-surface.js';
import { surfaceCoverageProblems } from './surfaces.js';

/** `Authorization: Bearer <name>`; `bad` is answered by the authenticator itself, as a host does. */
const CALLERS: Readonly<Record<string, Caller>> = { artist: ARTIST, admin: ADMIN };

const authenticate: RestAuthenticator = async (request, reply) => {
  const name = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
  if (name === undefined) return null;
  if (name === 'bad') {
    await reply.code(401).send({ error: 'Session revoked or expired', code: 'SESSION_REVOKED' });
    return undefined;
  }
  return CALLERS[name] ?? null;
};

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function serve() {
  const host = fakeHost();
  const registry = new OperationRegistry<FakeTx>({ knownScopes: SCOPES, knownEventTypes: EVENTS }).register(
    renameNote,
    readNote,
    purgeNotes,
  );
  const server = Fastify();
  const routes = registerRestSurface(server, registry, { host, authenticate });
  await server.ready();
  app = server;
  return { server, host, registry, routes };
}

describe('generated REST surface', () => {
  it('serves every registered operation where it declares, and nothing else', async () => {
    const { server, registry, routes } = await serve();
    expect(surfaceCoverageProblems(registry, routes)).toEqual([]);
    expect(server.hasRoute({ method: 'PATCH', url: '/api/notes/:id/title' })).toBe(true);
    expect(server.hasRoute({ method: 'GET', url: '/api/notes/:id' })).toBe(true);
    expect(server.hasRoute({ method: 'DELETE', url: '/api/notes' })).toBe(true);
  });

  it('runs a write from the body, the path naming the target', async () => {
    const { server, host } = await serve();
    const response = await server.inject({
      method: 'PATCH',
      url: '/api/notes/1/title',
      headers: { authorization: 'Bearer artist' },
      // The body's id is ignored: the path decides which note is renamed.
      payload: { id: 2, title: 'Plate' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: 1, title: 'Plate' });
    expect(host.events.map((event) => event.payload)).toEqual([{ id: 1, title: 'Plate' }]);
  });

  it('reads a GET from the query string and path', async () => {
    const { server } = await serve();
    const response = await server.inject({
      method: 'GET',
      url: '/api/notes/1?extra=1',
      headers: { authorization: 'Bearer artist' },
    });
    expect([response.statusCode, response.json()]).toEqual([200, { id: 1 }]);
  });

  it('answers 401 without credentials, and lets the host answer a bad one', async () => {
    const { server } = await serve();
    const anonymous = await server.inject({ method: 'GET', url: '/api/notes/1' });
    expect([anonymous.statusCode, anonymous.json()]).toEqual([
      401,
      { error: 'Not authenticated', code: 'UNAUTHENTICATED' },
    ]);
    const revoked = await server.inject({
      method: 'GET',
      url: '/api/notes/1',
      headers: { authorization: 'Bearer bad' },
    });
    expect(revoked.json()).toEqual({ error: 'Session revoked or expired', code: 'SESSION_REVOKED' });
  });

  it("answers V2's error format for validation, access and missing targets", async () => {
    const { server } = await serve();
    const invalid = await server.inject({
      method: 'PATCH',
      url: '/api/notes/1/title',
      headers: { authorization: 'Bearer artist' },
      payload: { title: '' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({
      error: 'Validation failed',
      code: 'VALIDATION_FAILED',
      details: { title: [expect.any(String)] },
    });

    const forbidden = await server.inject({
      method: 'DELETE',
      url: '/api/notes',
      headers: { authorization: 'Bearer artist' },
    });
    expect([forbidden.statusCode, forbidden.json<{ code: string }>().code]).toEqual([403, 'FORBIDDEN']);

    const missing = await server.inject({
      method: 'GET',
      url: '/api/notes/42',
      headers: { authorization: 'Bearer artist' },
    });
    expect([missing.statusCode, missing.json<{ code: string }>().code]).toEqual([404, 'NOT_FOUND']);
  });

  it("leaves the handler's own errors and server faults to the app's error handler", async () => {
    const { server } = await serve();
    let handled: unknown;
    // Registered after `ready()` is too late; a fresh instance carries the handler from the start.
    const withHandler = Fastify();
    withHandler.setErrorHandler((error, _request, reply) => {
      handled = error;
      return reply.code(599).send({ error: 'mapped by the app' });
    });
    const registry = new OperationRegistry<FakeTx>({ knownScopes: SCOPES, knownEventTypes: EVENTS }).register(
      renameNote,
    );
    const host = { ...fakeHost(), transaction: () => Promise.reject(new Error('connection lost')) };
    registerRestSurface(withHandler, registry, { host, authenticate });
    const response = await withHandler.inject({
      method: 'PATCH',
      url: '/api/notes/1/title',
      headers: { authorization: 'Bearer artist' },
      payload: { title: 'x' },
    });
    await withHandler.close();
    expect(response.statusCode).toBe(599);
    expect(handled).toBeInstanceOf(Error);
    expect(server.hasRoute({ method: 'DELETE', url: '/api/notes' })).toBe(true);
  });

  it('answers 204 with no body when the operation declares it', async () => {
    const quiet = {
      ...purgeNotes,
      rest: { method: 'DELETE' as const, path: '/api/notes', successStatus: 204 as const },
    };
    const registry = new OperationRegistry<FakeTx>({ knownScopes: SCOPES, knownEventTypes: EVENTS }).register(
      quiet,
    );
    const server = Fastify();
    registerRestSurface(server, registry, { host: fakeHost(), authenticate });
    const response = await server.inject({
      method: 'DELETE',
      url: '/api/notes',
      headers: { authorization: 'Bearer admin' },
    });
    await server.close();
    expect([response.statusCode, response.body]).toEqual([204, '']);
  });
});
