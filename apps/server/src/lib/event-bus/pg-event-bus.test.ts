// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventBus } from '@review/core-server';
import { describeEventBusContract } from '@review/core-server/testing';
import { createPgEventBus, ensureEventBusSchema } from './pg-event-bus.js';

/**
 * A stand-in for the PostgreSQL server, enough for the bus: `LISTEN`/`UNLISTEN`, `pg_notify`
 * (delivered to every listening connection, after the call returns, as the server does on commit),
 * and the relay table. The real server runs the same suite in `integration/event-bus-pg.itest.ts`.
 */
class FakeClient extends EventEmitter {
  readonly channels = new Set<string>();
  released = false;
  destroyed = false;
  constructor(private readonly server: FakeServer) {
    super();
  }
  query(text: string, values: unknown[] = []): Promise<{ rows: unknown[] }> {
    if (this.destroyed) return Promise.reject(new Error('Connection terminated'));
    const listen = /^(UN)?LISTEN "(.+)"$/.exec(text);
    if (listen?.[2] !== undefined) {
      if (listen[1]) this.channels.delete(listen[2]);
      else this.channels.add(listen[2]);
      return Promise.resolve({ rows: [] });
    }
    return this.server.query(text, values);
  }
  release(destroy?: boolean | Error): void {
    this.released = true;
    if (destroy !== undefined && destroy !== false) this.kill();
  }
  /** The backend goes away: the connection reports it and stops listening. */
  kill(err?: Error): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.channels.clear();
    if (err) this.emit('error', err);
    this.emit('end');
  }
}

class FakeServer {
  readonly clients: FakeClient[] = [];
  readonly relay = new Map<string, { payload: string; createdAt: number }>();
  readonly statements: string[] = [];
  failConnect = false;
  private serial = 0;

  pool(): Pool {
    const pool = {
      connect: () => {
        if (this.failConnect) return Promise.reject(new Error('connection refused'));
        const client = new FakeClient(this);
        this.clients.push(client);
        return Promise.resolve(client);
      },
      query: (text: string, values: unknown[] = []) => this.query(text, values),
    };
    return pool as unknown as Pool;
  }

  query(text: string, values: unknown[]): Promise<{ rows: unknown[] }> {
    this.statements.push(text);
    if (text.startsWith('select pg_notify')) {
      const [channel, payload] = values as [string, string];
      const targets = this.clients.filter((c) => !c.destroyed && c.channels.has(channel));
      setTimeout(() => {
        for (const client of targets) client.emit('notification', { channel, payload, processId: 1 });
      }, 0);
      return Promise.resolve({ rows: [] });
    }
    if (text.startsWith('insert into')) {
      this.serial += 1;
      const id = String(this.serial);
      this.relay.set(id, { payload: values[0] as string, createdAt: Date.now() });
      return Promise.resolve({ rows: [{ id }] });
    }
    if (text.startsWith('select payload')) {
      const row = this.relay.get(values[0] as string);
      return Promise.resolve({ rows: row ? [{ payload: row.payload }] : [] });
    }
    if (text.startsWith('delete from')) {
      const keepMs = (values[0] as number) * 1000;
      for (const [id, row] of this.relay) if (Date.now() - row.createdAt >= keepMs) this.relay.delete(id);
      return Promise.resolve({ rows: [] });
    }
    return Promise.resolve({ rows: [] });
  }
}

const contractServer = new FakeServer();
describeEventBusContract('PostgreSQL adapter on a fake server', {
  create: () => Promise.resolve(createPgEventBus({ pool: contractServer.pool() })),
});

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

describe('PostgreSQL event bus', () => {
  const opened: EventBus[] = [];
  afterEach(async () => {
    for (const bus of opened.splice(0)) await bus.close();
  });
  function open(server: FakeServer, extra: Partial<Parameters<typeof createPgEventBus>[0]> = {}): EventBus {
    const bus = createPgEventBus({ pool: server.pool(), ...extra });
    opened.push(bus);
    return bus;
  }

  it('sends a small payload inline and a large one through the relay table', async () => {
    const server = new FakeServer();
    const bus = open(server);
    await bus.publish('c', 'small');
    await bus.publish('c', 'x'.repeat(9_000));
    expect(server.relay.size).toBe(1);
    expect(server.statements.filter((s) => s.startsWith('insert into review_bus.relay'))).toHaveLength(1);
  });

  it('waits for the schema before the first relay write', async () => {
    const server = new FakeServer();
    let ready!: () => void;
    const schemaReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const bus = open(server, { schemaReady });
    const publishing = bus.publish('c', 'x'.repeat(9_000));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(server.relay.size).toBe(0);
    ready();
    await publishing;
    expect(server.relay.size).toBe(1);
  });

  it('drops a notification it cannot read rather than failing', async () => {
    const server = new FakeServer();
    const onError = vi.fn();
    const bus = open(server, { onError });
    const seen: string[] = [];
    await bus.subscribe('c', (p) => seen.push(p));
    const listener = server.clients[0];
    listener?.emit('notification', { channel: 'c', payload: 'garbage' });
    listener?.emit('notification', { channel: 'c', payload: 'r:not-a-number' });
    listener?.emit('notification', { channel: 'c', payload: 'r:999' });
    listener?.emit('notification', { channel: 'c' });
    listener?.emit('notification', { channel: 'other', payload: 'i:x' });
    listener?.emit('notification', { channel: 'c', payload: 'i:ok' });
    await waitFor(() => seen.length === 1, 'the readable message');
    expect(seen).toEqual(['ok']);
  });

  it('tells about a relay row it could not read', async () => {
    const server = new FakeServer();
    const onError = vi.fn();
    const bus = open(server, { onError });
    await bus.subscribe('c', vi.fn());
    vi.spyOn(server, 'query').mockRejectedValueOnce(new Error('read failed'));
    server.clients[0]?.emit('notification', { channel: 'c', payload: 'r:1' });
    await waitFor(() => onError.mock.calls.length > 0, 'the error report');
    expect(onError.mock.calls[0]?.[1]).toEqual({ channel: 'c', stage: 'relay-read' });
  });

  it('listens again on a new connection after an error or a clean end', async () => {
    const server = new FakeServer();
    const onError = vi.fn();
    const receiver = open(server, { onError, tuning: { reconnectDelayMs: 4 } });
    const sender = open(server);
    const seen: string[] = [];
    await receiver.subscribe('c', (p) => seen.push(p));

    server.clients[0]?.kill(new Error('terminated by administrator'));
    await waitFor(
      () => server.clients.length === 2 && server.clients[1]?.channels.has('c') === true,
      'relisten',
    );
    expect(onError).toHaveBeenCalledWith(expect.any(Error), { stage: 'listener' });

    server.clients[1]?.kill();
    await waitFor(
      () => server.clients.length === 3 && server.clients[2]?.channels.has('c') === true,
      'relisten',
    );
    await sender.publish('c', 'back');
    await waitFor(() => seen.includes('back'), 'a message after the reconnections');
  });

  it('keeps trying to listen while the server refuses connections', async () => {
    const server = new FakeServer();
    const bus = open(server, { tuning: { reconnectDelayMs: 4 } });
    server.failConnect = true;
    await expect(bus.subscribe('c', vi.fn())).rejects.toThrow('connection refused');
    server.failConnect = false;
    await waitFor(
      () => server.clients.some((c) => c.channels.has('c')),
      'a listener once the server is back',
    );
  });

  it('stops listening to a channel when its last handler leaves', async () => {
    const server = new FakeServer();
    const bus = open(server);
    const first = await bus.subscribe('c', vi.fn());
    const second = await bus.subscribe('c', vi.fn());
    await first.unsubscribe();
    expect(server.clients[0]?.channels.has('c')).toBe(true);
    await second.unsubscribe();
    expect(server.clients[0]?.channels.has('c')).toBe(false);
  });

  it('sweeps relay rows past the keep delay, from a receiver as well', async () => {
    const server = new FakeServer();
    const receiver = open(server, { tuning: { relayKeepSeconds: 0, sweepIntervalMs: 5 } });
    const seen: string[] = [];
    await receiver.subscribe('c', (p) => seen.push(p));
    const large = 'y'.repeat(9_000);
    const sender = createPgEventBus({ pool: server.pool() });
    await sender.publish('c', large);
    await sender.close();
    await waitFor(() => seen.length === 1, 'the relayed message');
    await waitFor(() => server.relay.size === 0, 'the sweep');
  });

  it('destroys its listening connection on close instead of pooling it', async () => {
    const server = new FakeServer();
    const bus = createPgEventBus({ pool: server.pool() });
    await bus.subscribe('c', vi.fn());
    await bus.close();
    await bus.close();
    expect(server.clients[0]?.destroyed).toBe(true);
  });

  it('refuses a schema name that is not a plain identifier', () => {
    expect(() => createPgEventBus({ pool: new FakeServer().pool(), schema: 'bad; drop' })).toThrow(
      'plain identifier',
    );
  });
});

describe('ensureEventBusSchema', () => {
  it('creates the schema and both tables under a lock, in one transaction', async () => {
    const server = new FakeServer();
    await ensureEventBusSchema(server.pool());
    const client = server.clients[0];
    expect(client?.released).toBe(true);
    expect(server.statements[0]).toBe('begin');
    expect(server.statements.at(-1)).toBe('commit');
    expect(server.statements.join('\n')).toContain(
      'create table if not exists review_bus.socket_io_attachments',
    );
  });

  it('rolls back and rethrows when a statement fails', async () => {
    const server = new FakeServer();
    const original = server.query.bind(server);
    vi.spyOn(server, 'query').mockImplementation((text, values) =>
      text.startsWith('create schema')
        ? Promise.reject(new Error('permission denied'))
        : original(text, values),
    );
    await expect(ensureEventBusSchema(server.pool())).rejects.toThrow('permission denied');
    expect(server.statements).toContain('rollback');
    expect(server.clients[0]?.released).toBe(true);
  });
});
