// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { kyselyOnTransaction, type RawSqlExecutor, TransactionOwnershipError } from './transaction-kysely.js';

interface Db {
  note: { id: number; title: string };
}

/** Records which Prisma raw method each statement went through, and answers canned rows. */
function recorder(rows: unknown[] = [], affected = 0) {
  const calls: { method: 'query' | 'execute'; sql: string; values: unknown[] }[] = [];
  const executor: RawSqlExecutor = {
    $queryRawUnsafe: (query, ...values) => {
      calls.push({ method: 'query', sql: query, values });
      return Promise.resolve(rows);
    },
    $executeRawUnsafe: (query, ...values) => {
      calls.push({ method: 'execute', sql: query, values });
      return Promise.resolve(affected);
    },
  };
  return { calls, db: kyselyOnTransaction<Db>(executor) };
}

describe('kyselyOnTransaction', () => {
  it('runs a select as a parameterised raw query and returns its rows', async () => {
    const { calls, db } = recorder([{ id: 3, title: 'Plate' }]);
    const rows = await db.selectFrom('note').selectAll().where('id', '=', 3).execute();
    expect(rows).toEqual([{ id: 3, title: 'Plate' }]);
    expect(calls).toEqual([{ method: 'query', sql: 'select * from "note" where "id" = $1', values: [3] }]);
  });

  it('runs a write without RETURNING as an execute, reporting the affected rows', async () => {
    const { calls, db } = recorder([], 2);
    const result = await db
      .updateTable('note')
      .set({ title: 'x' })
      .where('id', '>', 1)
      .executeTakeFirstOrThrow();
    expect(result.numUpdatedRows).toBe(2n);
    expect(calls[0]?.method).toBe('execute');
  });

  it('runs a write with RETURNING as a query, counting the returned rows', async () => {
    const { calls, db } = recorder([{ id: 9 }]);
    const inserted = await db
      .insertInto('note')
      .values({ id: 9, title: 't' })
      .returning('id')
      .executeTakeFirst();
    expect(inserted).toEqual({ id: 9 });
    expect(calls[0]?.method).toBe('query');
  });

  it('runs raw SQL as a query', async () => {
    const { calls, db } = recorder([{ locked: true }]);
    const result = await sql<{ locked: boolean }>`select pg_try_advisory_xact_lock(${42}) as locked`.execute(
      db,
    );
    expect(result.rows).toEqual([{ locked: true }]);
    expect(calls[0]).toMatchObject({ method: 'query', values: [42] });
  });

  it('streams the whole result as one chunk', async () => {
    const { db } = recorder([{ id: 1, title: 'a' }]);
    const chunks: unknown[] = [];
    for await (const row of db.selectFrom('note').selectAll().stream()) chunks.push(row);
    expect(chunks).toEqual([{ id: 1, title: 'a' }]);
  });

  it('refuses to open a transaction of its own', async () => {
    const { db } = recorder();
    await expect(db.transaction().execute(() => Promise.resolve())).rejects.toBeInstanceOf(
      TransactionOwnershipError,
    );
  });

  it('closes without touching the pool, which is Prisma’s', async () => {
    const { db } = recorder();
    await expect(db.destroy()).resolves.toBeUndefined();
  });
});
