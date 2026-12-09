// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Redis, type RedisOptions } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { logger } from './logger.js';
import { registerShutdownTask, SHUTDOWN_PHASE } from './gracefulShutdown.js';

/**
 * Shared Redis access of the API process.
 *
 * **Support for volatile state** (rate limiter, presence, live rooms, 2FA anti-replay): one command client and one shared heartbeat.
 * All this state used to live in process memory — two replicas doubled the quotas, and a restart erased the live rooms. The messages
 * between processes no longer go through Redis: they use the event bus (`lib/event-bus`).
 */
const url = new URL(env.REDIS_URL);

const redisConnectionOptions = {
  host: url.hostname,
  port: url.port ? Number(url.port) : 6379,
  username: url.username || undefined,
  password: url.password || undefined,
  db: url.pathname && url.pathname !== '/' ? Number(url.pathname.slice(1)) : 0,
  maxRetriesPerRequest: null,
} as const;

/**
 * Short identifier of this process. It prefixes the volatile entries: a vanished replica leaves identifiable entries, which their expiry
 * eventually removes.
 */
export const INSTANCE_ID = randomUUID().slice(0, 8);

/**
 * Subset of ioredis actually used by the volatile state. A single method: `call` covers all commands, which keeps the
 * test double (`lib/redisFake`) small and verifiable.
 */
export interface RedisClientLike {
  call(command: string, ...args: (string | number)[]): Promise<unknown>;
}

/**
 * A command that has not replied within one second is lost. Without a bound, a Redis outage would never return control: every HTTP request would
 * wait for the reconnection.
 */
const COMMAND_TIMEOUT_MS = 1_000;
/** A Redis outage emits one error per reconnection attempt: only one is logged. */
const ERROR_LOG_THROTTLE_MS = 30_000;
/** Period of the heartbeat (lease refresh, mirror reconciliation). */
export const HEARTBEAT_INTERVAL_MS = 20_000;

function clientOptions(role: string, extra: RedisOptions = {}): RedisOptions {
  return {
    host: redisConnectionOptions.host,
    port: redisConnectionOptions.port,
    username: redisConnectionOptions.username,
    password: redisConnectionOptions.password,
    db: redisConnectionOptions.db,
    connectionName: `review-${role}-${INSTANCE_ID}`,
    maxRetriesPerRequest: 2,
    ...extra,
  };
}

const lastErrorLog = new Map<string, number>();

function attachErrorLogging(client: Redis, role: string): void {
  client.on('error', (err: unknown) => {
    const now = Date.now();
    if (now - (lastErrorLog.get(role) ?? 0) < ERROR_LOG_THROTTLE_MS) return;
    lastErrorLog.set(role, now);
    logger.warn({ err, role }, '[redis] connection error');
  });
}

let commandClient: Redis | null = null;
let testDouble: RedisClientLike | null = null;
let shutdownRegistered = false;

function ensureShutdownTask(): void {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  registerShutdownTask({ name: 'redis', phase: SHUTDOWN_PHASE.DISCONNECT, run: closeRedis });
}

/** Shared command client (lazy). The test double replaces it entirely. */
export function getRedis(): RedisClientLike {
  if (testDouble) return testDouble;
  if (!commandClient) {
    commandClient = new Redis(clientOptions('cmd', { commandTimeout: COMMAND_TIMEOUT_MS }));
    attachErrorLogging(commandClient, 'cmd');
    ensureShutdownTask();
  }
  return commandClient;
}

// ── Shared heartbeat ──

const heartbeatTasks = new Set<() => Promise<void>>();
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/** Runs one heartbeat turn (exported for tests: no clock wait). */
export async function runHeartbeat(): Promise<void> {
  for (const task of heartbeatTasks) {
    try {
      await task();
    } catch (err) {
      logger.warn({ err }, '[redis] heartbeat failed');
    }
  }
}

/**
 * Registers a periodic job local to the process: refreshing the expiry leases of this process's entries, and reconciling the read mirrors. It is not a
 * scheduled job (those are in the job queue): it only makes sense in the process holding the connections, and must not run twice.
 */
export function onHeartbeat(task: () => Promise<void>): void {
  heartbeatTasks.add(task);
  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(() => void runHeartbeat(), HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();
  }
}

// ── Graceful shutdown ──

async function quit(client: Redis): Promise<void> {
  try {
    await client.quit();
  } catch (err) {
    logger.warn({ err }, '[redis] unclean shutdown');
    client.disconnect();
  }
}

/** Closes all Redis connections of the process (shutdown task, DISCONNECT phase). */
export async function closeRedis(): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  const client = commandClient;
  commandClient = null;
  if (client) await quit(client);
}

// ── Read helpers ──

/** Array reply (HGETALL, ZRANGEBYSCORE, SMEMBERS, MGET…) normalised to strings. */
export const redisStrings = (reply: unknown): string[] =>
  Array.isArray(reply) ? reply.map((v) => (v === null || v === undefined ? '' : String(v))) : [];

/** MGET array reply: keeps the holes (`null`) to distinguish an absent key. */
export const redisNullableStrings = (reply: unknown): (string | null)[] =>
  Array.isArray(reply) ? reply.map((v) => (typeof v === 'string' ? v : null)) : [];

/** Defensive parsing of a JSON record stored in Redis (shared channel). */
export function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Test hooks: substitution of the client. */
export const __redisTesting = {
  setClient(client: RedisClientLike | null): void {
    testDouble = client;
  },
  runHeartbeat,
  reset(): void {
    testDouble = null;
    heartbeatTasks.clear();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  },
};
