// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { poolSettings } from './prisma.js';

/**
 * PERF-04 / INFRA-10 — the pool must not follow the hardware, and a runaway query must not hold its connection forever.
 *
 * Since the `pg` driver adapter, the bounds are pool settings rather than URL parameters: these cases pin down how the URL
 * written by the compose file (`connection_limit`, `pool_timeout`) and the `DB_*` variables become those settings, and that
 * the URL handed to the driver keeps the operator's own parameters byte for byte.
 */
const HOST = 'postgresql://review:pw@postgres:5432/review';
const BASE = `${HOST}?schema=public`;

describe('poolSettings', () => {
  it('bounds the pool, the wait and the duration of a request by default', () => {
    expect(poolSettings(BASE, {})).toEqual({
      connectionString: HOST,
      max: 10,
      connectionTimeoutMillis: 20_000,
      statement_timeout: 60_000,
    });
  });

  it('reads the bounds the compose file writes in the URL, and strips them from the driver URL', () => {
    expect(poolSettings(`${BASE}&connection_limit=4&pool_timeout=5`, { DB_POOL: '30' })).toEqual({
      connectionString: HOST,
      max: 4,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 60_000,
    });
  });

  it('leaves an operator-written `options` alone, encoding included, and sets no timeout of its own', () => {
    const settings = poolSettings(`${BASE}&options=-c%20statement_timeout%3D10000&sslmode=require`, {});
    expect(settings?.connectionString).toBe(`${HOST}?options=-c%20statement_timeout%3D10000&sslmode=require`);
    expect(settings).not.toHaveProperty('statement_timeout');
  });

  it('follows DB_POOL, DB_POOL_TIMEOUT and DB_STATEMENT_TIMEOUT_MS', () => {
    expect(
      poolSettings(BASE, { DB_POOL: '4', DB_POOL_TIMEOUT: '30', DB_STATEMENT_TIMEOUT_MS: '5000' }),
    ).toMatchObject({ max: 4, connectionTimeoutMillis: 30_000, statement_timeout: 5000 });
  });

  it('ignores a value that is not a positive integer', () => {
    // A `DB_POOL=0` or `DB_POOL=abc` set by mistake must not produce a pool that cannot connect: we fall back to the default.
    for (const bad of ['0', '-3', 'abc', '', '2.5']) {
      expect(poolSettings(BASE, { DB_POOL: bad })?.max, bad).toBe(10);
      expect(poolSettings(`${HOST}?connection_limit=${bad}`, {})?.max, bad).toBe(10);
    }
  });

  it('passes a non-default schema to the adapter', () => {
    expect(poolSettings(`${HOST}?schema=tenant_a`, {})).toMatchObject({
      connectionString: HOST,
      schema: 'tenant_a',
    });
  });

  it('does not touch a URL that is not a PostgreSQL connection', () => {
    expect(poolSettings(undefined, {})).toBeUndefined();
    expect(poolSettings('', {})).toBeUndefined();
    expect(poolSettings('mysql://u:p@h/db', {})).toBeUndefined();
  });

  it('does not take a "?" in the password for the start of the query', () => {
    // A badly encoded password would otherwise make half the credentials pass as parameters.
    expect(poolSettings('postgresql://u:pa?ss@h:5432/db?connection_limit=3', {})).toMatchObject({
      connectionString: 'postgresql://u:pa?ss@h:5432/db',
      max: 3,
    });
  });
});
