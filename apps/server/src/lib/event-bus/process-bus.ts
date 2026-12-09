// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import pg from 'pg';
import type { BusSubscription, EventBus } from '@review/core-server';
import { env } from '../../config/env.js';
import { logger } from '../logger.js';
import { registerShutdownTask, SHUTDOWN_PHASE } from '../gracefulShutdown.js';
import { createPgEventBus, ensureEventBusSchema } from './pg-event-bus.js';

/**
 * The process's event bus: the messages between server replicas and workers (worker events, live
 * rooms, presence, session revocation, user cache).
 *
 * Handlers register at any time, usually at import; the transport is armed only by an entry point
 * (`startEventBus`: the HTTP app, the socket server, the worker). Before that, publishing does nothing
 * and no connection opens, so a unit test that imports a service never reaches the database.
 *
 * Publishing is best effort: a lost message is caught up by the receivers' heartbeat or periodic
 * sweep, so it is logged and never fails the caller.
 */

type ChannelHandler = (payload: string) => void;

/** Connections of the bus pool: the listening one, publishing, and the socket.io adapter's. */
const BUS_POOL_SIZE = 4;

const handlers = new Map<string, Set<ChannelHandler>>();
const subscriptions = new Map<string, Promise<BusSubscription | null>>();
let bus: EventBus | null = null;
let pool: pg.Pool | null = null;

function dispatch(channel: string, payload: string): void {
  for (const handler of handlers.get(channel) ?? []) {
    try {
      handler(payload);
    } catch (err) {
      logger.warn({ err, channel }, '[event-bus] message handler failed');
    }
  }
}

function openChannel(channel: string): void {
  if (!bus || subscriptions.has(channel)) return;
  const pending = bus
    .subscribe(channel, (payload) => {
      dispatch(channel, payload);
    })
    .catch((err: unknown) => {
      // The bus keeps the channel and listens again once its connection is back.
      logger.warn({ err, channel }, '[event-bus] subscription failed');
      return null;
    });
  subscriptions.set(channel, pending);
}

/** Registers a channel handler. The network subscription waits for the transport to be armed. */
export function subscribeBus(channel: string, handler: ChannelHandler): void {
  let set = handlers.get(channel);
  if (!set) {
    set = new Set();
    handlers.set(channel, set);
  }
  set.add(handler);
  openChannel(channel);
}

/** Best-effort publication; resolves once handed to the transport, never rejects. */
export async function publishBus(channel: string, payload: string): Promise<void> {
  if (!bus) return;
  try {
    await bus.publish(channel, payload);
  } catch (err) {
    logger.warn({ err, channel }, '[event-bus] publish failed');
  }
}

/** Arms the transport with a given bus (the PostgreSQL one in production, a memory hub in tests). */
export function installEventBus(next: EventBus): void {
  if (bus) return;
  bus = next;
  for (const channel of handlers.keys()) openChannel(channel);
}

/**
 * Arms the PostgreSQL transport: a small pool of its own, the bus schema created in the background
 * (only large payloads need it), and the shutdown task. Idempotent.
 */
export function startEventBus(): void {
  if (bus) return;
  const busPool = new pg.Pool({ connectionString: env.DATABASE_URL, max: BUS_POOL_SIZE });
  busPool.on('error', (err) => {
    logger.warn({ err }, '[event-bus] idle connection error');
  });
  pool = busPool;
  const schemaReady = ensureEventBusSchema(busPool).catch((err: unknown) => {
    logger.error({ err }, '[event-bus] schema setup failed');
  });
  installEventBus(
    createPgEventBus({
      pool: busPool,
      schemaReady,
      onError: (err, context) => {
        logger.warn({ err, ...context }, '[event-bus] transport error');
      },
    }),
  );
  registerShutdownTask({ name: 'event-bus', phase: SHUTDOWN_PHASE.DISCONNECT, run: closeEventBus });
}

/** The bus pool, shared with the socket.io adapter; `null` until `startEventBus`. */
export function eventBusPool(): pg.Pool | null {
  return pool;
}

/** Closes the bus, then its pool (shutdown task, DISCONNECT phase). */
export async function closeEventBus(): Promise<void> {
  const [current, currentPool] = [bus, pool];
  bus = null;
  pool = null;
  subscriptions.clear();
  await current?.close();
  await currentPool?.end();
}

/** Test hooks: inject a message, record what is published, or forget every handler and the bus. */
export const __eventBusTesting = {
  /** Arms a transport that records each publication, at the moment of the call, and delivers nothing. */
  record(): { channel: string; payload: string }[] {
    const published: { channel: string; payload: string }[] = [];
    installEventBus({
      publish(channel, payload) {
        published.push({ channel, payload });
        return Promise.resolve();
      },
      subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      close: () => Promise.resolve(),
    });
    return published;
  },
  deliver(channel: string, payload: string): void {
    dispatch(channel, payload);
  },
  async reset(): Promise<void> {
    handlers.clear();
    subscriptions.clear();
    const current = bus;
    bus = null;
    pool = null;
    await current?.close();
  },
};
