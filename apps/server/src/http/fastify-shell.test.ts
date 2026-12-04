// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';

// The assembled app without Redis, as in app.test.ts: every request below is answered before any
// database or queue is reached.
vi.mock('../lib/redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/redis.js')>()),
  enableRedisTransport: vi.fn(),
}));

import express, { type Express } from 'express';
import request from 'supertest';
import { buildExpressApp } from '../app.js';
import { AppError } from '../lib/errors.js';
import { buildFastifyShell, shellRequestListener, type NativeRoutes } from './fastify-shell.js';

const STREAM_BYTES = 20 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const BODY_LIMIT = '2mb';
const LAST_MODIFIED = 'Wed, 02 Dec 2026 10:00:00 GMT';

const shelled = async (app: Express, native?: NativeRoutes) =>
  shellRequestListener(await buildFastifyShell(app, native ? { native } : {}));

/** Helmet's headers and CORS's, as V2's Express app sends them. */
const SECURITY_HEADERS = [
  'content-security-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'origin-agent-cluster',
  'referrer-policy',
  'strict-transport-security',
  'x-content-type-options',
  'x-dns-prefetch-control',
  'x-download-options',
  'x-frame-options',
  'x-permitted-cross-domain-policies',
  'x-xss-protection',
  'access-control-allow-origin',
  'vary',
];

const v2Alone = buildExpressApp({ rateLimit: false });
const v2Shelled = await shelled(buildExpressApp({ rateLimit: false }));

/** A minimal Express app parsing bodies the way V2 does, to check what reaches a route. */
function echoApp(): Express {
  const app = express();
  app.use(express.json({ limit: BODY_LIMIT }));
  app.use(express.urlencoded({ extended: false, limit: BODY_LIMIT }));
  app.post('/echo', (req, res) => {
    res.json({ body: req.body as unknown });
  });
  return app;
}

describe('Fastify shell around the V2 Express app', () => {
  it('answers like Express alone on a public route, security headers included', async () => {
    const [direct, shell] = await Promise.all([
      request(v2Alone).get('/api/openapi.json'),
      request(v2Shelled).get('/api/openapi.json'),
    ]);
    expect(shell.status).toBe(direct.status);
    expect(shell.body).toEqual(direct.body);
    expect(shell.headers['x-content-type-options']).toBe('nosniff');
    expect(shell.headers['content-security-policy']).toBe(direct.headers['content-security-policy']);
  });

  it('keeps the error shape of a refused call', async () => {
    const [direct, shell] = await Promise.all([
      request(v2Alone).get('/api/projects'),
      request(v2Shelled).get('/api/projects'),
    ]);
    expect(shell.status).toBe(401);
    expect(shell.body).toEqual(direct.body);
  });

  it('answers a body sent to an unknown route with a 404 instead of hanging (probe finding 1)', async () => {
    // Express consumes the body, finds no route and hands over to Fastify, which would wait for a
    // body already read without the shell's pass-through parser.
    const res = await request(v2Shelled)
      .patch('/api/does-not-exist')
      .send({ trim: { inFrame: 1 } })
      .timeout(5_000);
    expect(res.status).toBe(404);
  });

  it('answers an unknown path with a JSON 404 in the V2 error format, where Express alone sent HTML', async () => {
    // V2 had no 404 handler of its own: Express answered its HTML "Cannot GET" page.
    const [direct, shell] = await Promise.all([
      request(v2Alone).get('/api/does-not-exist'),
      request(v2Shelled).get('/api/does-not-exist'),
    ]);
    expect(direct.status).toBe(404);
    expect(direct.headers['content-type']).toMatch(/text\/html/);
    expect(shell.status).toBe(404);
    expect(shell.body).toEqual({ error: 'Not found', code: 'NOT_FOUND' });
  });

  it('keeps the Express ETag, byte for byte, and answers 304 to a fresh conditional GET (probe finding 3)', async () => {
    const [direct, shell] = await Promise.all([
      request(v2Alone).get('/api/openapi.json'),
      request(v2Shelled).get('/api/openapi.json'),
    ]);
    expect(direct.headers.etag).toMatch(/^W\//);
    expect(shell.headers.etag).toBe(direct.headers.etag);
    const tag = String(shell.headers.etag);
    const [directAgain, shellAgain] = await Promise.all([
      request(v2Alone).get('/api/openapi.json').set('If-None-Match', tag),
      request(v2Shelled).get('/api/openapi.json').set('If-None-Match', tag),
    ]);
    expect(directAgain.status).toBe(304);
    expect(shellAgain.status).toBe(304);
    expect(shellAgain.text).toBe('');
    expect(shellAgain.headers['content-type']).toBeUndefined();
  });

  it('never answers 304 to an error, even with a matching tag', async () => {
    const refused = await request(v2Shelled).get('/api/projects');
    const again = await request(v2Shelled)
      .get('/api/projects')
      .set('If-None-Match', String(refused.headers.etag));
    expect(again.status).toBe(401);
  });

  it('echoes the x-request-id nginx sent, or a new UUID (probe finding 3)', async () => {
    const given = await request(v2Shelled).get('/api/openapi.json').set('x-request-id', 'nginx-abc-123');
    expect(given.headers['x-request-id']).toBe('nginx-abc-123');
    const fresh = await request(v2Shelled).get('/api/openapi.json');
    expect(fresh.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('answers 413 in the V2 error format to a body over the limit (V2 answered 500)', async () => {
    const big = { blob: 'x'.repeat(2 * 1024 * 1024 + 10) };
    const [direct, shell] = await Promise.all([
      request(v2Alone).post('/api/auth/login').send(big).timeout(10_000),
      request(v2Shelled).post('/api/auth/login').send(big).timeout(10_000),
    ]);
    expect(direct.status).toBe(413);
    expect(shell.status).toBe(413);
    expect(shell.body).toEqual({ error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' });
  });
});

describe('Fastify shell mechanics (minimal Express apps)', () => {
  it('trusts exactly the proxies Express trusts: the client IP behind nginx (probe finding 2)', async () => {
    const ipApp = (hops: number) => {
      const app = express();
      app.set('trust proxy', hops);
      app.get('/ip', (req, res) => {
        res.json({ ip: req.ip });
      });
      return app;
    };
    const behindProxy = await request(await shelled(ipApp(1)))
      .get('/ip')
      .set('X-Forwarded-For', '203.0.113.7');
    expect(behindProxy.body).toEqual({ ip: '203.0.113.7' });
    // TRUST_PROXY=0: a spoofed header is ignored, as with Express alone.
    const direct = await request(ipApp(0)).get('/ip').set('X-Forwarded-For', '203.0.113.7');
    const spoofed = await request(await shelled(ipApp(0)))
      .get('/ip')
      .set('X-Forwarded-For', '203.0.113.7');
    expect(spoofed.body).toEqual(direct.body);
    expect(spoofed.body).not.toEqual({ ip: '203.0.113.7' });
  });

  it('lets JSON and urlencoded bodies reach the Express route', async () => {
    const shell = await shelled(echoApp());
    const json = await request(shell).post('/echo').send({ name: 'shot 010' }).timeout(5_000);
    const form = await request(shell).post('/echo').type('form').send('name=shot+010').timeout(5_000);
    expect(json.body).toEqual({ body: { name: 'shot 010' } });
    expect(form.body).toEqual({ body: { name: 'shot 010' } });
  });

  it('refuses a body over the limit the way Express alone does', async () => {
    const big = { blob: 'x'.repeat(2 * 1024 * 1024 + 10) };
    const direct = await request(echoApp()).post('/echo').send(big).timeout(10_000);
    const shell = await request(await shelled(echoApp()))
      .post('/echo')
      .send(big)
      .timeout(10_000);
    expect(shell.status).toBe(direct.status);
  });

  it('streams a large response and answers a Range request', async () => {
    const file = Buffer.alloc(STREAM_BYTES, 7);
    const app = express();
    app.get('/file', (req, res) => {
      const range = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
      if (range) {
        const [start, end] = [Number(range[1]), Number(range[2])];
        res
          .status(206)
          .set('Content-Range', `bytes ${start}-${end}/${file.length}`)
          .end(file.subarray(start, end + 1));
        return;
      }
      res.set('Content-Length', String(file.length));
      let offset = 0;
      const pump = (): void => {
        while (offset < file.length) {
          const chunk = file.subarray(offset, offset + STREAM_CHUNK_BYTES);
          offset += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });
    const shell = await shelled(app);
    const full = await request(shell)
      .get('/file')
      .buffer(true)
      .parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (chunk: Buffer) => parts.push(chunk));
        res.on('end', () => {
          done(null, Buffer.concat(parts));
        });
      });
    const part = await request(shell).get('/file').set('Range', 'bytes=0-1023');
    expect((full.body as Buffer).length).toBe(file.length);
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 0-1023/${file.length}`);
  });
});

// The V2 app plus two routes served by Fastify itself, as moved routes will be.
const native = await shelled(buildExpressApp({ rateLimit: false }), async (scope) => {
  scope.get('/api/native-sample', () => ({ served: 'fastify' }));
  scope.get('/api/native-sample/fails', () => {
    throw new AppError('Project is archived', 403, 'PROJECT_ARCHIVED');
  });
  scope.get('/api/native-sample/crashes', () => {
    throw new Error('database exploded with secrets');
  });
  scope.get('/api/native-sample/refused', () => {
    throw Object.assign(new Error('Unsupported Media Type'), { statusCode: 415 });
  });
  scope.get('/api/native-sample/teapot', () => {
    throw Object.assign(new Error('Range not satisfiable'), { statusCode: 416 });
  });
  scope.get(
    '/api/native-sample/validated',
    {
      schema: {
        querystring: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      },
    },
    () => ({ ok: true }),
  );
  scope.get('/api/native-sample/dated', (_request, reply) => {
    void reply.header('last-modified', LAST_MODIFIED);
    return { dated: true };
  });
  scope.post('/api/native-sample', () => ({ created: true }));
});

describe('native routes scope (probe finding 4)', () => {
  it('hides an unhandled error behind the V2 500', async () => {
    const res = await request(native).get('/api/native-sample/crashes');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
  });

  it('keeps the status and message of Fastify refusals, with a translatable code where one exists', async () => {
    const media = await request(native).get('/api/native-sample/refused');
    expect(media.status).toBe(415);
    expect(media.body).toEqual({ error: 'Unsupported Media Type', code: 'BAD_CONTENT_TYPE' });
    const range = await request(native).get('/api/native-sample/teapot');
    expect(range.status).toBe(416);
    expect(range.body).toEqual({ error: 'Range not satisfiable' });
    const invalid = await request(native).get('/api/native-sample/validated');
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('answers 304 on Last-Modified as Express does, and never to a write', async () => {
    const dated = await request(native)
      .get('/api/native-sample/dated')
      .set('If-Modified-Since', LAST_MODIFIED);
    expect(dated.status).toBe(304);
    const first = await request(native).post('/api/native-sample');
    const again = await request(native)
      .post('/api/native-sample')
      .set('If-None-Match', String(first.headers.etag));
    expect(again.status).toBe(200);
  });

  it('carries the same security headers and CORS as an Express route', async () => {
    const origin = 'http://localhost:5173';
    const [expressRoute, nativeRoute] = await Promise.all([
      request(native).get('/api/openapi.json').set('Origin', origin),
      request(native).get('/api/native-sample').set('Origin', origin),
    ]);
    expect(nativeRoute.body).toEqual({ served: 'fastify' });
    for (const name of SECURITY_HEADERS)
      expect(nativeRoute.headers[name], name).toBe(expressRoute.headers[name]);
    expect(nativeRoute.headers['x-request-id']).toBeDefined();
    expect(nativeRoute.headers.etag).toMatch(/^W\//);
  });

  it('answers a thrown AppError in the V2 error format', async () => {
    const res = await request(native).get('/api/native-sample/fails');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Project is archived', code: 'PROJECT_ARCHIVED' });
  });
});
