// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { IncomingMessage } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { observeHttpRequest } from '../lib/metrics.js';
import { httpLogger } from '../middleware/httpLogger.js';
import {
  identityMax,
  identityRateKey,
  rateLimitCheck,
  type RateLimitCheck,
  type RateLimitOptions,
  type RateLimitRequest,
} from '../middleware/rateLimit.js';

/**
 * Global rate limiter ceilings, per fifteen-minute window.
 *
 * The former single ceiling (5,000 per IP) was shared by a whole studio behind one NAT exit:
 * fifty people, about 5.5 requests per second to share, whereas merely opening a project costs
 * a dozen. This failure mode had already been observed: a simple test run saturated the counter.
 *
 * The authenticated account therefore has its own counter. The anonymous ceiling keeps its
 * original value: lowering it would silently tighten the public surfaces (client sharing,
 * login, documentation) this limiter really protects.
 */
const GLOBAL_MAX_PER_USER = 6_000;
const GLOBAL_MAX_PER_IP = 5_000;
const V1_MAX = 10_000;
const LIMIT_WINDOW_MS = 15 * 60 * 1000;

/** The `/api` limiter: keyed by authenticated account, falling back to IP for anonymous requests. */
export const GLOBAL_LIMIT = {
  name: 'global',
  windowMs: LIMIT_WINDOW_MS,
  keyGenerator: identityRateKey,
  max: identityMax(GLOBAL_MAX_PER_USER, GLOBAL_MAX_PER_IP),
} satisfies RateLimitOptions<RateLimitRequest>;

/** The integration API's own ceiling, on top of the global one, keyed by IP. */
export const V1_LIMIT = {
  name: 'v1',
  windowMs: LIMIT_WINDOW_MS,
  max: V1_MAX,
} satisfies RateLimitOptions<RateLimitRequest>;

/** Whether `url` is `prefix` or below it, as Express's `app.use(prefix, …)` matches. */
export function isUnder(url: string, prefix: string): boolean {
  const path = url.split('?', 1)[0] ?? '';
  return path === prefix || path.startsWith(`${prefix}/`);
}

export interface NativeMiddlewareOptions {
  /** `false` only in integration tests, as `createApp({ rateLimit: false })`. */
  rateLimit: boolean;
}

/**
 * What Express's global middlewares give a V2 route and the shell does not give a native one: the
 * access log (pino-http, same options and request id), the latency histogram, and the `/api` and
 * `/api/v1` rate limits. The limiters carry the same names as Express's, so a caller's requests count
 * against one budget wherever the route lives. Registered on the native scope only.
 */
export function registerNativeMiddlewares(scope: FastifyInstance, options: NativeMiddlewareOptions): void {
  scope.addHook('onRequest', (request, reply, done) => {
    // pino-http keeps an id already on the request: the shell's, which the response header carries.
    (request.raw as IncomingMessage & { id?: unknown }).id = request.id;
    httpLogger(request.raw, reply.raw);
    observeHttpRequest(request.method, request.url, reply.raw);
    done();
  });
  if (!options.rateLimit) return;

  const limits: { prefix: string; check: RateLimitCheck<FastifyRequest> }[] = [
    { prefix: '/api', check: rateLimitCheck<FastifyRequest>(GLOBAL_LIMIT) },
    { prefix: '/api/v1', check: rateLimitCheck<FastifyRequest>(V1_LIMIT) },
  ];
  scope.addHook('onRequest', async (request, reply) => {
    for (const { prefix, check } of limits) {
      if (isUnder(request.url, prefix) && !(await check.allows(request))) {
        return reply.code(429).send(check.message);
      }
    }
    return undefined;
  });
}
