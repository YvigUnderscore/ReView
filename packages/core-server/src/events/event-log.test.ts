// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { kyselyOnTransaction, type RawSqlExecutor } from '../db/transaction-kysely.js';
import {
  appendEvent,
  consumeEvents,
  EVENT_LOG_LOCK_KEY,
  type EventLogDatabase,
  readEvents,
} from './event-log.js';

/** Records the statements each piece of the log sends, and answers canned rows in turn. */
function recorder(answers: unknown[][] = []) {
  const statements: { sql: string; values: unknown[] }[] = [];
  const next = () => Promise.resolve(answers.shift() ?? []);
  const executor: RawSqlExecutor = {
    $queryRawUnsafe: (sql, ...values) => {
      statements.push({ sql, values });
      return next();
    },
    $executeRawUnsafe: (sql, ...values) => {
      statements.push({ sql, values });
      return Promise.resolve(1);
    },
  };
  return { statements, db: kyselyOnTransaction<EventLogDatabase>(executor) };
}

describe('appendEvent', () => {
  it('takes the log lock, then inserts the event as JSON, and returns its seq', async () => {
    const { statements, db } = recorder([[{ '?column?': 1 }], [{ seq: 41n }]]);
    const seq = await appendEvent(db, {
      type: 'version.statusChanged',
      payload: { id: 3, status: 'APPROVED' },
      actorUserId: 7,
      operationId: 'version.setStatus',
    });
    expect(seq).toBe(41n);
    expect(statements[0]).toEqual({
      sql: 'select 1 from pg_advisory_xact_lock($1)',
      values: [EVENT_LOG_LOCK_KEY],
    });
    expect(statements[1]?.sql).toBe(
      'insert into "core"."event" ("type", "payload", "actor_user_id", "operation_id") values ($1, $2, $3, $4) returning "seq"',
    );
    expect(statements[1]?.values).toEqual([
      'version.statusChanged',
      '{"id":3,"status":"APPROVED"}',
      7,
      'version.setStatus',
    ]);
  });

  it('stores an absent payload as JSON null', async () => {
    const { statements, db } = recorder([[], [{ seq: 1n }]]);
    await appendEvent(db, {
      type: 'project.touched',
      payload: undefined,
      actorUserId: null,
      operationId: null,
    });
    expect(statements[1]?.values[1]).toBe('null');
  });
});

describe('readEvents', () => {
  it('reads after a seq, in order, bounded, and maps columns to fields', async () => {
    const createdAt = new Date('2026-12-04T00:00:00Z');
    const row = {
      seq: 5n,
      id: 'e',
      type: 'a.b',
      payload: { x: 1 },
      actor_user_id: null,
      operation_id: 'a.do',
      created_at: createdAt,
    };
    const { statements, db } = recorder([[row]]);
    const events = await readEvents(db, 4n, 10);
    expect(events).toEqual([
      { seq: 5n, id: 'e', type: 'a.b', payload: { x: 1 }, actorUserId: null, operationId: 'a.do', createdAt },
    ]);
    expect(statements[0]).toEqual({
      sql: 'select * from "core"."event" where "seq" > $1 order by "seq" limit $2',
      values: [4n, 10],
    });
  });
});

describe('consumeEvents', () => {
  const event = (seq: bigint) => ({
    seq,
    id: `id-${String(seq)}`,
    type: 'a.b',
    payload: {},
    actor_user_id: null,
    operation_id: null,
    created_at: new Date(0),
  });

  it('locks its cursor, hands over the next events, then moves the cursor past them', async () => {
    const { statements, db } = recorder([[{ last_seq: 2n }], [event(3n), event(5n)]]);
    const seen: bigint[] = [];
    const handled = await consumeEvents(
      (work) => work(db),
      'feed',
      (logged) => {
        seen.push(logged.seq);
        return Promise.resolve();
      },
      { batchSize: 50 },
    );
    expect([handled, seen]).toEqual([2, [3n, 5n]]);
    expect(statements.map((statement) => statement.sql)).toEqual([
      'insert into "core"."event_cursor" ("consumer", "last_seq") values ($1, $2) on conflict ("consumer") do nothing',
      'select "last_seq" from "core"."event_cursor" where "consumer" = $1 for update',
      'select * from "core"."event" where "seq" > $1 order by "seq" limit $2',
      'update "core"."event_cursor" set "last_seq" = $1, "updated_at" = now() where "consumer" = $2',
    ]);
    expect(statements[3]?.values).toEqual([5n, 'feed']);
  });

  it('leaves the cursor alone when there is nothing new', async () => {
    const { statements, db } = recorder([[{ last_seq: 9n }], []]);
    const handled = await consumeEvents(
      (work) => work(db),
      'feed',
      () => Promise.resolve(),
      { batchSize: 50 },
    );
    expect(handled).toBe(0);
    expect(statements).toHaveLength(3);
  });

  it('does not move the cursor when a handler throws', async () => {
    const { statements, db } = recorder([[{ last_seq: 0n }], [event(1n), event(2n)]]);
    const failing = consumeEvents(
      (work) => work(db),
      'feed',
      (logged) => (logged.seq === 2n ? Promise.reject(new Error('mail server down')) : Promise.resolve()),
      { batchSize: 50 },
    );
    await expect(failing).rejects.toThrow('mail server down');
    expect(statements.some((statement) => statement.sql.startsWith('update'))).toBe(false);
  });
});
