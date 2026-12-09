// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Pool, PoolClient, Notification } from 'pg';
import { ignoreFailure } from '../ignoreFailure.js';
import {
  EventBusClosedError,
  assertBusChannel,
  assertBusPayload,
  busPayloadBytes,
  type BusMessageHandler,
  type BusSubscription,
  type EventBus,
} from '@review/core-server';

/**
 * The `EventBus` on PostgreSQL `LISTEN/NOTIFY`.
 *
 * - One pooled connection per bus holds the `LISTEN`s. It is never handed back to the pool alive:
 *   a connection still listening would leak notifications to whoever borrowed it next.
 * - A notification holds less than 8000 bytes. A bigger payload is written to the relay table and
 *   only its id travels; the receivers read it back, and rows older than `relayKeepSeconds` are swept.
 * - Each channel's messages are handed to the handlers one after the other, a relayed one included,
 *   so a small message never overtakes the large one published before it.
 * - When the listening connection drops, the bus reconnects and listens again; what was published
 *   meanwhile is lost, which the port allows (receivers re-read state on their heartbeat).
 */

/** Notification payload marks: the message itself, or the id of its relay row. */
const INLINE_MARK = 'i:';
const RELAY_MARK = 'r:';
/** PostgreSQL refuses a notification payload of 8000 bytes or more; the margin is for the mark. */
const NOTIFY_LIMIT_BYTES = 7_990;

export interface PgEventBusTuning {
  /** Largest inline notification, mark included; bigger payloads go through the relay table. */
  readonly notifyThresholdBytes: number;
  /** How long a relay row stays readable: longer than any receiver takes to fetch it. */
  readonly relayKeepSeconds: number;
  /** How often this bus sweeps relay rows older than `relayKeepSeconds`. */
  readonly sweepIntervalMs: number;
  /** Base delay before listening again after the connection dropped (plus or minus half, at random). */
  readonly reconnectDelayMs: number;
}

export const DEFAULT_PG_EVENT_BUS_TUNING: PgEventBusTuning = {
  notifyThresholdBytes: NOTIFY_LIMIT_BYTES,
  relayKeepSeconds: 300,
  sweepIntervalMs: 60_000,
  reconnectDelayMs: 2_000,
};

export interface PgEventBusOptions {
  /** Owned by the caller, who ends it after closing the bus. One of its connections listens. */
  readonly pool: Pool;
  /** Schema of the relay table, created by `ensureEventBusSchema`. */
  readonly schema?: string;
  readonly tuning?: Partial<PgEventBusTuning>;
  /** Awaited before the first relay write, when the relay table is being created in the background. */
  readonly schemaReady?: Promise<void>;
  /** Told about a handler that threw, a relay row that could not be read, a lost connection. */
  readonly onError?: (err: unknown, context: { channel?: string; stage: string }) => void;
}

export const DEFAULT_EVENT_BUS_SCHEMA = 'review_bus';
/** Lock taken while creating the bus schema, so two processes starting together do not race. */
const SCHEMA_LOCK_KEY = 0x7276_6275;

/** Marks SQL text; values are always bound, only the checked schema name is interpolated. */
const sql = String.raw;

function checkedSchema(schema: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Event bus schema must be a plain identifier');
  return schema;
}

/**
 * Creates the bus schema: the relay table, and the attachments table of the socket.io adapter,
 * which relays its own large packets the same way. Idempotent, safe to run from every process.
 */
export async function ensureEventBusSchema(pool: Pool, schema = DEFAULT_EVENT_BUS_SCHEMA): Promise<void> {
  const name = checkedSchema(schema);
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock($1)', [SCHEMA_LOCK_KEY]);
    await client.query(sql`create schema if not exists ${name}`);
    await client.query(
      sql`create table if not exists ${name}.relay (
        id bigserial primary key,
        created_at timestamptz not null default now(),
        payload text not null
      )`,
    );
    await client.query(
      sql`create table if not exists ${name}.socket_io_attachments (
        id bigserial unique,
        created_at timestamptz default now(),
        payload bytea
      )`,
    );
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(ignoreFailure('[event-bus] schema setup rollback failed'));
    throw err;
  } finally {
    client.release();
  }
}

/** `LISTEN` takes an identifier: the checked channel name, double-quoted. */
const quoted = (channel: string): string => `"${channel}"`;

export function createPgEventBus(options: PgEventBusOptions): EventBus {
  const { pool } = options;
  const schema = checkedSchema(options.schema ?? DEFAULT_EVENT_BUS_SCHEMA);
  const tuning: PgEventBusTuning = { ...DEFAULT_PG_EVENT_BUS_TUNING, ...options.tuning };
  const onError = options.onError ?? (() => undefined);
  const relayTable = `${schema}.relay`;

  const handlers = new Map<string, Set<BusMessageHandler>>();
  /** Per channel, the end of the delivery chain: messages are handed over in arrival order. */
  const chains = new Map<string, Promise<void>>();
  let listener: PoolClient | null = null;
  let connecting: Promise<PoolClient> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  async function readPayload(channel: string, raw: string): Promise<string | null> {
    if (raw.startsWith(INLINE_MARK)) return raw.slice(INLINE_MARK.length);
    if (!raw.startsWith(RELAY_MARK)) return null;
    const id = raw.slice(RELAY_MARK.length);
    if (!/^\d+$/.test(id)) return null;
    // Receivers sweep too: the rows of a publisher that died must still go.
    startSweep();
    try {
      const result = await pool.query<{ payload: string }>(
        sql`select payload from ${relayTable} where id = $1`,
        [id],
      );
      return result.rows[0]?.payload ?? null;
    } catch (err) {
      onError(err, { channel, stage: 'relay-read' });
      return null;
    }
  }

  function dispatch(channel: string, payload: string): void {
    for (const handler of [...(handlers.get(channel) ?? [])]) {
      try {
        handler(payload);
      } catch (err) {
        onError(err, { channel, stage: 'handler' });
      }
    }
  }

  function onNotification(message: Notification): void {
    const { channel, payload } = message;
    if (closed || payload === undefined || !handlers.has(channel)) return;
    const previous = chains.get(channel) ?? Promise.resolve();
    const next = previous.then(async () => {
      const body = await readPayload(channel, payload);
      if (body !== null && !closed) dispatch(channel, body);
    });
    chains.set(channel, next);
    void next.finally(() => {
      if (chains.get(channel) === next) chains.delete(channel);
    });
  }

  function dropListener(client: PoolClient, err?: Error): void {
    if (listener !== client) return;
    listener = null;
    client.removeAllListeners('notification');
    // `true` destroys the connection instead of pooling it: it may still be listening.
    client.release(err ?? true);
  }

  function scheduleReconnect(): void {
    if (closed || reconnectTimer || handlers.size === 0) return;
    const delay = Math.floor(tuning.reconnectDelayMs * (0.5 + Math.random()));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void ensureListener().catch(() => {
        scheduleReconnect();
      });
    }, delay);
    reconnectTimer.unref?.();
  }

  async function openListener(): Promise<PoolClient> {
    const client = await pool.connect();
    client.on('notification', onNotification);
    client.on('error', (err: Error) => {
      onError(err, { stage: 'listener' });
      dropListener(client, err);
      scheduleReconnect();
    });
    // A server that closes the connection cleanly (restart, idle cut) ends it without an error.
    client.on('end', () => {
      // Our own release ends the client too: only the live listener calls for a reconnection.
      if (listener !== client) return;
      dropListener(client);
      scheduleReconnect();
    });
    try {
      for (const channel of handlers.keys()) await client.query(`LISTEN ${quoted(channel)}`);
    } catch (err) {
      client.removeAllListeners('notification');
      client.release(err instanceof Error ? err : true);
      throw err;
    }
    if (closed) {
      client.release(true);
      throw new EventBusClosedError();
    }
    listener = client;
    return client;
  }

  function ensureListener(): Promise<PoolClient> {
    if (listener) return Promise.resolve(listener);
    connecting ??= openListener().finally(() => {
      connecting = null;
    });
    return connecting;
  }

  function startSweep(): void {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => {
      pool
        .query(sql`delete from ${relayTable} where created_at < now() - make_interval(secs => $1)`, [
          tuning.relayKeepSeconds,
        ])
        .catch((err: unknown) => {
          onError(err, { stage: 'relay-sweep' });
        });
    }, tuning.sweepIntervalMs);
    sweepTimer.unref?.();
  }

  return {
    async publish(channel, payload) {
      if (closed) throw new EventBusClosedError();
      assertBusChannel(channel);
      assertBusPayload(channel, payload);
      const inline = INLINE_MARK + payload;
      if (busPayloadBytes(inline) <= tuning.notifyThresholdBytes) {
        await pool.query('select pg_notify($1, $2)', [channel, inline]);
        return;
      }
      await options.schemaReady;
      startSweep();
      const inserted = await pool.query<{ id: string }>(
        sql`insert into ${relayTable} (payload) values ($1) returning id::text as id`,
        [payload],
      );
      const id = inserted.rows[0]?.id;
      if (id === undefined) throw new Error('Event bus relay row was not written');
      await pool.query('select pg_notify($1, $2)', [channel, RELAY_MARK + id]);
    },

    async subscribe(channel, handler): Promise<BusSubscription> {
      if (closed) throw new EventBusClosedError();
      assertBusChannel(channel);
      let set = handlers.get(channel);
      const isNew = !set;
      if (!set) {
        set = new Set();
        handlers.set(channel, set);
      }
      set.add(handler);
      if (isNew) {
        try {
          // `LISTEN` is idempotent: run it even when the listener just opened with this channel,
          // since a listener already connecting may have read `handlers` before it was added.
          const client = await ensureListener();
          await client.query(`LISTEN ${quoted(channel)}`);
        } catch (err) {
          scheduleReconnect();
          throw err;
        }
      }
      const registered = set;
      return {
        async unsubscribe() {
          registered.delete(handler);
          if (registered.size > 0 || handlers.get(channel) !== registered) return;
          handlers.delete(channel);
          if (listener) {
            await listener
              .query(`UNLISTEN ${quoted(channel)}`)
              .catch(ignoreFailure('[event-bus] unlisten failed', { channel }, 'debug'));
          }
        },
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      handlers.clear();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (sweepTimer) clearInterval(sweepTimer);
      reconnectTimer = null;
      sweepTimer = null;
      // A listener still connecting is waited for, then released below; its failure is already told.
      await connecting?.catch(ignoreFailure('[event-bus] listener closed while connecting', {}, 'debug'));
      if (listener) dropListener(listener);
      await Promise.allSettled([...chains.values()]);
    },
  };
}
