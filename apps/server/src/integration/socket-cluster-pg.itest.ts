// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { Server as SocketServer } from 'socket.io';
import { createAdapter } from '@socket.io/postgres-adapter';
import { io as connectClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventBus } from '@review/core-server';
import { env } from '../config/env.js';
import {
  DEFAULT_EVENT_BUS_SCHEMA,
  createPgEventBus,
  ensureEventBusSchema,
} from '../lib/event-bus/pg-event-bus.js';
import { WORKER_EVENTS_CHANNEL, decodeWorkerEvent, encodeWorkerEvent } from '../lib/workerEvents.js';

/**
 * Two server replicas on one database, as in a scaled deployment: each has its own HTTP server,
 * socket.io server and bus pool. A browser connected to one must get what the other emits, and a
 * worker event published on the bus must reach it through whichever replica relays it.
 */

interface Replica {
  readonly http: HttpServer;
  readonly io: SocketServer;
  readonly pool: pg.Pool;
  readonly bus: EventBus;
  readonly url: string;
}

async function startReplica(): Promise<Replica> {
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 4 });
  const http = createServer();
  const io = new SocketServer(http);
  io.adapter(createAdapter(pool, { tableName: `${DEFAULT_EVENT_BUS_SCHEMA}.socket_io_attachments` }));
  io.on('connection', (socket) => {
    socket.on('join', (room: string, ack: () => void) => {
      void Promise.resolve(socket.join(room)).then(ack);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return { http, io, pool, bus: createPgEventBus({ pool }), url: `http://127.0.0.1:${String(port)}` };
}

async function stopReplica(replica: Replica): Promise<void> {
  await replica.bus.close();
  await replica.io.close();
  await replica.pool.end();
}

function nextMessage<T>(socket: ClientSocket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`No "${event}" within the delay`));
    }, 10_000);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('socket.io across two replicas on PostgreSQL', () => {
  let a: Replica;
  let b: Replica;
  let browser: ClientSocket;

  beforeAll(async () => {
    const setup = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
    await ensureEventBusSchema(setup);
    await setup.end();
    a = await startReplica();
    b = await startReplica();
    browser = connectClient(b.url, { transports: ['websocket'], reconnection: false });
    await nextMessage(browser, 'connect');
    await browser.emitWithAck('join', 'project:7');
    // The adapter learns about the other replica through its heartbeat; a room emit before that
    // still reaches it, so no wait is needed beyond the join acknowledgement.
  });

  afterAll(async () => {
    browser.close();
    await stopReplica(a);
    await stopReplica(b);
  });

  it('delivers to a browser on replica B what replica A emits to its room', async () => {
    const received = nextMessage<{ id: number }>(browser, 'media:update');
    a.io.to('project:7').emit('media:update', { id: 42 });
    expect(await received).toEqual({ id: 42 });
  });

  it('carries a packet larger than a database notification holds', async () => {
    const large = { notes: 'é'.repeat(9_000) };
    const received = nextMessage<typeof large>(browser, 'project:bulk');
    a.io.to('project:7').emit('project:bulk', large);
    expect(await received).toEqual(large);
  });

  it('relays a worker event published on the bus to the browser, through the other replica', async () => {
    // Replica A relays worker events, as `SocketService` does; the browser sits on replica B.
    const subscription = await a.bus.subscribe(WORKER_EVENTS_CHANNEL, (raw) => {
      const event = decodeWorkerEvent(raw);
      if (event?.type === 'project')
        a.io.to(`project:${String(event.projectId)}`).emit(event.event, event.payload);
    });
    const workerPool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
    const worker = createPgEventBus({ pool: workerPool });
    try {
      const received = nextMessage<{ synced: number }>(browser, 'tracker:synced');
      await worker.publish(
        WORKER_EVENTS_CHANNEL,
        encodeWorkerEvent({ type: 'project', projectId: 7, event: 'tracker:synced', payload: { synced: 3 } }),
      );
      expect(await received).toEqual({ synced: 3 });
    } finally {
      await subscription.unsubscribe();
      await worker.close();
      await workerPool.end();
    }
  });
});
