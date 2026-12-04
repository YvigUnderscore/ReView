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
import { buildFastifyShell, shellRequestListener } from './fastify-shell.js';

const STREAM_BYTES = 20 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const BODY_LIMIT = '2mb';

const shelled = async (app: Express) => shellRequestListener(await buildFastifyShell(app));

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

  it('answers an unknown path with a JSON 404 where Express alone sent an HTML page', async () => {
    // V2 has no 404 handler of its own. The status is unchanged; the body is Fastify's.
    const [direct, shell] = await Promise.all([
      request(v2Alone).get('/api/does-not-exist'),
      request(v2Shelled).get('/api/does-not-exist'),
    ]);
    expect(direct.status).toBe(404);
    expect(direct.headers['content-type']).toMatch(/text\/html/);
    expect(shell.status).toBe(404);
    expect(shell.body).toMatchObject({ statusCode: 404, error: 'Not Found' });
  });

  it('records what Express routes lose through the shell until step 3: ETag/304 and the request id', async () => {
    // Probe finding 3: the plugin swaps Express's res.send for Fastify's, skipping Express's ETag and
    // freshness check, and sets req.id first, so V2's logger neither generates nor echoes
    // x-request-id. Step 3 of the phase 2a plan restores both on the Fastify side and flips this test.
    const [direct, shell] = await Promise.all([
      request(v2Alone).get('/api/openapi.json'),
      request(v2Shelled).get('/api/openapi.json'),
    ]);
    expect(direct.headers.etag).toBeDefined();
    expect(direct.headers['x-request-id']).toBeDefined();
    expect(shell.headers.etag).toBeUndefined();
    expect(shell.headers['x-request-id']).toBeUndefined();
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
