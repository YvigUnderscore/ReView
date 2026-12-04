// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthResolution } from '../lib/authResolution.js';

const { resolveAuthorization } = vi.hoisted(() => ({
  resolveAuthorization:
    vi.fn<(authorization: string | undefined, method: string) => Promise<AuthResolution>>(),
}));
vi.mock('../middleware/auth.js', () => ({ resolveAuthorization }));

import { restAuthenticator } from './rest-authenticator.js';

/** Runs the authenticator on one request and reports what it answered or returned. */
async function authenticate(url: string, authorization?: string) {
  const app = Fastify();
  let caller: unknown = 'not reached';
  app.all('/*', async (request, reply) => {
    caller = await restAuthenticator(request, reply);
    if (caller !== undefined) return reply.send({ passed: true });
    return reply;
  });
  const response = await app.inject({
    method: 'POST',
    url,
    ...(authorization === undefined ? {} : { headers: { authorization } }),
  });
  await app.close();
  return { caller, status: response.statusCode, body: response.json<unknown>() };
}

beforeEach(() => {
  resolveAuthorization.mockReset();
});

describe('restAuthenticator', () => {
  it('keeps an API token on /api/v1 before looking it up', async () => {
    const outcome = await authenticate('/api/versions/1/status', 'Bearer rvk_abc');
    expect(outcome.status).toBe(403);
    expect(outcome.body).toMatchObject({ code: 'API_TOKEN_V1_ONLY' });
    expect(resolveAuthorization).not.toHaveBeenCalled();
  });

  it("answers V2's refusal itself", async () => {
    resolveAuthorization.mockResolvedValue({
      ok: false,
      status: 401,
      body: { error: 'Not authenticated', code: 'TOKEN_REQUIRED' },
    });
    const outcome = await authenticate('/api/versions/1/status');
    expect(outcome).toEqual({
      caller: undefined,
      status: 401,
      body: { error: 'Not authenticated', code: 'TOKEN_REQUIRED' },
    });
    expect(resolveAuthorization).toHaveBeenCalledWith(undefined, 'POST');
  });

  it('turns a session into a caller without a token', async () => {
    resolveAuthorization.mockResolvedValue({
      ok: true,
      user: { id: 4, email: 'a@b.c', role: 'ARTIST' },
      sessionId: 's',
    });
    const outcome = await authenticate('/api/versions/1/status', 'Bearer jwt');
    expect(outcome.caller).toEqual({ userId: 4, role: 'ARTIST' });
  });

  it("carries a token's scopes and project confinement", async () => {
    resolveAuthorization.mockResolvedValue({
      ok: true,
      user: { id: 4, email: 'a@b.c', role: 'ARTIST' },
      apiToken: { id: 9, scopes: ['shots:write'], projectId: 3 },
    });
    const confined = await authenticate('/api/v1/shots/1', 'Bearer rvk_abc');
    expect(confined.caller).toEqual({
      userId: 4,
      role: 'ARTIST',
      apiToken: { scopes: ['shots:write'], projectId: 3 },
    });

    resolveAuthorization.mockResolvedValue({
      ok: true,
      user: { id: 4, email: 'a@b.c', role: 'ARTIST' },
      apiToken: { id: 9, scopes: ['shots:read'] },
    });
    const free = await authenticate('/api/v1/shots/1', 'Bearer rvk_abc');
    expect(free.caller).toEqual({ userId: 4, role: 'ARTIST', apiToken: { scopes: ['shots:read'] } });
  });
});
