// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registry } from '../lib/metrics.js';
import { __rateLimitTesting } from '../middleware/rateLimit.js';
import { isUnder, registerNativeMiddlewares } from './native-middlewares.js';

/** Counts which limiter names each request went through; `total` is what every hit reports. */
function countingLimiters(total: number) {
  const names: string[] = [];
  __rateLimitTesting.setCounterFactory((name) => ({
    hit: () => {
      names.push(name);
      return Promise.resolve(total);
    },
  }));
  return names;
}

const nativeApp = async (rateLimit = true) => {
  const app = Fastify();
  await app.register((scope) => {
    registerNativeMiddlewares(scope, { rateLimit });
    scope.get('/api/things/:id', () => ({ ok: true }));
    scope.get('/api/v1/things/:id', () => ({ ok: true }));
    scope.get('/health', () => ({ ok: true }));
    return Promise.resolve();
  });
  return app;
};

afterEach(() => {
  __rateLimitTesting.setCounterFactory(null);
});

describe('native middlewares — rate limits', () => {
  it('counts an /api route against the global limiter, and an /api/v1 route against both', async () => {
    const names = countingLimiters(1);
    const app = await nativeApp();
    expect((await app.inject({ url: '/api/things/1' })).statusCode).toBe(200);
    expect(names).toEqual(['global']);
    names.length = 0;
    expect((await app.inject({ url: '/api/v1/things/1' })).statusCode).toBe(200);
    expect(names).toEqual(['global', 'v1']);
  });

  it('answers 429 with the limiter message once the ceiling is passed', async () => {
    countingLimiters(Number.MAX_SAFE_INTEGER);
    const app = await nativeApp();
    const reply = await app.inject({ url: '/api/things/1' });
    expect(reply.statusCode).toBe(429);
    expect(reply.json()).toEqual({ error: 'Too many requests, try again later.' });
  });

  it('refuses when the counter fails (fail-closed, as the Express limiter)', async () => {
    __rateLimitTesting.setCounterFactory(() => ({ hit: () => Promise.reject(new Error('counter down')) }));
    const app = await nativeApp();
    expect((await app.inject({ url: '/api/things/1' })).statusCode).toBe(429);
  });

  it('leaves paths outside /api alone, and every path when limiters are off (integration tests)', async () => {
    const names = countingLimiters(Number.MAX_SAFE_INTEGER);
    expect((await (await nativeApp()).inject({ url: '/health' })).statusCode).toBe(200);
    expect((await (await nativeApp(false)).inject({ url: '/api/things/1' })).statusCode).toBe(200);
    expect(names).toEqual([]);
  });
});

describe('native middlewares — metrics', () => {
  it('records a native request in the shared latency histogram', async () => {
    countingLimiters(1);
    const app = await nativeApp();
    await app.inject({ url: '/api/things/4242?x=1' });
    const metrics = await registry.getSingleMetricAsString('review_http_request_duration_seconds');
    expect(metrics).toContain('route="/api/things/:id"');
  });
});

describe('isUnder', () => {
  it('matches the prefix itself and paths below it, as Express mounts do', () => {
    expect(isUnder('/api', '/api')).toBe(true);
    expect(isUnder('/api/v1/x?y=1', '/api/v1')).toBe(true);
    expect(isUnder('/apix', '/api')).toBe(false);
    expect(isUnder('/api/v10', '/api/v1')).toBe(false);
  });
});
