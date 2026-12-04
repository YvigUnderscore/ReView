// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Every V2 route answers the same through the Fastify shell as from Express alone: status, headers
 * and body (phase 2a step 3, the condition set by the transition probe before any route moves).
 *
 * Each route is called without credentials or body, so the call stays harmless: most answer 401 at
 * the authentication middleware, public ones answer their real response. Both apps share one
 * database and run the requests one after the other, Express alone first.
 */
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { listExpressRoutes, recordExpressRoutes } from './express-routes.js';

recordExpressRoutes();
const { buildExpressApp, createApp } = await import('../app.js');

const expressAlone = buildExpressApp({ rateLimit: false });
const shell = await createApp({ rateLimit: false });
const routes = listExpressRoutes(expressAlone);

const REQUEST_TIMEOUT_MS = 10_000;
const ROUTE_FLOOR = 400;

/** Headers that differ between any two responses, whatever serves them. */
const PER_RESPONSE_HEADERS = new Set(['date', 'connection', 'keep-alive']);

/**
 * Routes whose body changes from one call to the next (uptime, counters, live state, the API
 * reference page's per-request script nonce): their status and header names are compared, not their
 * body nor the values derived from it.
 */
const VOLATILE_BODY = /^\/(metrics|(api\/)?health(\/(live|ready))?|api\/docs)$/;
const BODY_DERIVED_HEADERS = new Set(['etag', 'content-length', 'content-security-policy']);

const concrete = (path: string) => path.replace(/:\w+/g, '1');

async function call(app: Parameters<typeof request>[0], method: string, path: string, id: string) {
  const agent = request(app) as unknown as Record<string, (url: string) => request.Test>;
  const res = await agent[method.toLowerCase()]!(path).set('x-request-id', id).timeout(REQUEST_TIMEOUT_MS);
  return { status: res.status, headers: res.headers as Record<string, string>, text: res.text };
}

describe('Integration — every V2 route through the Fastify shell', () => {
  it('finds the whole route table', () => {
    expect(routes.length).toBeGreaterThan(ROUTE_FLOOR);
  });

  it('answers each route as Express alone does: status, headers, body', async () => {
    const differences: string[] = [];
    for (const [index, { method, path }] of routes.entries()) {
      const url = concrete(path);
      const id = `parity-${index}`;
      const direct = await call(expressAlone, method, url, id);
      const shelled = await call(shell, method, url, id);
      const label = `${method} ${path}`;
      const volatile = VOLATILE_BODY.test(url);

      if (shelled.status !== direct.status)
        differences.push(`${label}: status ${direct.status} → ${shelled.status}`);
      if (!volatile && shelled.text !== direct.text) differences.push(`${label}: body differs`);
      const names = new Set([...Object.keys(direct.headers), ...Object.keys(shelled.headers)]);
      for (const name of names) {
        if (PER_RESPONSE_HEADERS.has(name) || (volatile && BODY_DERIVED_HEADERS.has(name))) continue;
        if (shelled.headers[name] !== direct.headers[name]) {
          differences.push(
            `${label}: ${name} ${direct.headers[name] ?? '(none)'} → ${shelled.headers[name] ?? '(none)'}`,
          );
        }
      }
    }
    expect(differences).toEqual([]);
  }, 600_000);
});
