// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EventBus } from '@review/core-server';
import { describeEventBusContract } from '@review/core-server/testing';
import { env } from '../config/env.js';
import {
  createPgEventBus,
  ensureEventBusSchema,
  type PgEventBusTuning,
} from '../lib/event-bus/pg-event-bus.js';

/**
 * The `EventBus` contract on PostgreSQL, against the integration database. Each bus gets a pool of
 * its own, as each server or worker process would.
 */
function openBus(tuning: Partial<PgEventBusTuning> = {}): { bus: EventBus; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 3 });
  const bus = createPgEventBus({ pool, tuning });
  const close = bus.close.bind(bus);
  let ended: Promise<void> | undefined;
  return {
    pool,
    bus: {
      ...bus,
      close() {
        ended ??= close().then(() => pool.end());
        return ended;
      },
    },
  };
}

beforeAll(async () => {
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
  try {
    await ensureEventBusSchema(pool);
    // Twice: a second process starting on an existing schema must find nothing to do.
    await ensureEventBusSchema(pool);
  } finally {
    await pool.end();
  }
});

describeEventBusContract('PostgreSQL LISTEN/NOTIFY', { create: () => Promise.resolve(openBus().bus) });

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

describe('PostgreSQL event bus', () => {
  const opened: EventBus[] = [];
  const admin = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });

  afterAll(async () => {
    for (const bus of opened) await bus.close();
    await admin.end();
  });

  it('listens again after its connection is killed', async () => {
    const receiver = openBus({ reconnectDelayMs: 50 });
    const sender = openBus();
    opened.push(receiver.bus, sender.bus);
    const seen: string[] = [];
    await receiver.bus.subscribe('itest:reconnect', (p) => seen.push(p));

    await admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where datname = current_database() and query ilike 'LISTEN "itest:reconnect"%'`,
    );
    // Published until one gets through: those sent while the bus reconnects are lost, by contract.
    await waitFor(() => {
      void sender.bus.publish('itest:reconnect', 'after');
      return seen.includes('after');
    }, 'a message after the reconnection');
  });

  it('sweeps relay rows older than the keep delay', async () => {
    const { bus, pool } = openBus({ relayKeepSeconds: 0, sweepIntervalMs: 50 });
    opened.push(bus);
    await bus.publish('itest:sweep', 'x'.repeat(10_000));
    const deadline = Date.now() + 5_000;
    let left = Number.POSITIVE_INFINITY;
    while (Date.now() < deadline && left > 0) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      left = Number(
        (await pool.query<{ n: string }>('select count(*) as n from review_bus.relay')).rows[0]?.n,
      );
    }
    expect(left).toBe(0);
  });
});
