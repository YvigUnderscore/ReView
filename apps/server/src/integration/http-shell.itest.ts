// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Behaviours of the Fastify shell that V2's own suites do not reach (carried over from the transition
 * probe, `probes/fastify/REPORT.md`): Socket.io on the server the shell serves, and a signed webhook
 * whose raw body must cross the shell untouched.
 */
import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connectSocket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { encryptSecret } from '../lib/crypto.js';
import { prisma } from '../lib/prisma.js';
import { initSocket } from '../services/SocketService.js';

const app = await createApp({ rateLimit: false });
let token = '';
let projectId = 0;
let siteId = 0;

beforeAll(async () => {
  const status = await request(app).get('/api/setup/status');
  if (status.body.needsSetup) {
    // Same account as api.itest.ts: whichever file runs first creates it, the other logs in.
    const r = await request(app).post('/api/setup').send({
      studioName: 'CI Studio',
      adminEmail: 'ci-admin@review.local',
      adminPassword: 'admin1234',
      adminName: 'CI',
    });
    token = r.body.token;
  } else {
    for (const email of ['admin@review.local', 'ci-admin@review.local']) {
      const r = await request(app).post('/api/auth/login').send({ email, password: 'admin1234' });
      if (r.status === 200) {
        token = r.body.token;
        break;
      }
    }
  }
  const project = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `HTTP shell ${Date.now()}` });
  projectId = project.body.id ?? project.body.project?.id;
});

afterAll(async () => {
  if (siteId) {
    await prisma.shotgridConnection.deleteMany({ where: { siteId } });
    await prisma.shotgridSite.deleteMany({ where: { id: siteId } });
  }
});

describe('Integration — HTTP through the Fastify shell', () => {
  it('serves Socket.io and HTTP on the same server', async () => {
    const server = http.createServer(app);
    const io = initSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const client = connectSocket(`http://127.0.0.1:${port}`, { auth: { token }, transports: ['websocket'] });
    try {
      await new Promise<void>((resolve, reject) => {
        client.on('connect', () => {
          resolve();
        });
        client.on('connect_error', reject);
      });
      const received = new Promise<unknown>((resolve) => client.on('shell:ping', resolve));
      io.emit('shell:ping', { ok: true });
      expect(await received).toEqual({ ok: true });
      const health = await fetch(`http://127.0.0.1:${port}/api/health/live`);
      expect(health.status).toBe(200);
    } finally {
      client.close();
      await io.close();
    }
  });

  it('passes a signed webhook raw body through untouched', async () => {
    const site = await prisma.shotgridSite.create({
      data: { name: `shell-${Date.now()}`, baseUrl: `https://shell-${Date.now()}.invalid` },
    });
    siteId = site.id;
    const secret = randomBytes(16).toString('hex');
    const webhookToken = randomBytes(12).toString('hex');
    await prisma.shotgridConnection.create({
      data: {
        siteId,
        projectId,
        sgProjectId: 1,
        sgProjectName: 'shell',
        webhookToken,
        webhookSecret: encryptSecret(secret),
      },
    });
    const body = JSON.stringify({
      data: { event_type: 'Shotgun_Shot_Change', entity: { type: 'Shot', id: 1 } },
    });
    const sign = (raw: string) => `sha1=${createHmac('sha1', secret).update(raw).digest('hex')}`;
    const post = (raw: string) =>
      request(app)
        .post(`/api/shotgrid/webhook/${webhookToken}`)
        .set('Content-Type', 'application/json')
        .set('x-sg-signature', sign(body))
        .send(raw);

    // One altered byte breaks the signature: the route answers like an unknown token.
    expect((await post(body.replace('Shot', 'Shoe'))).status).toBe(404);
    expect((await post(body)).status).toBe(202);
  });
});
