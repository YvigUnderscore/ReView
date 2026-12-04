// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EventType, OperationId } from '@review/contracts';
import { type ColumnType, type Generated, type Kysely, sql } from 'kysely';

/**
 * The event log: every domain change, in commit order. Operations append to it in their own
 * transaction (through the registry, never by hand); consumers (activity feed, webhooks,
 * notifications, plugins, the desktop sync) read it from a cursor each.
 *
 * Tables live in the `core` schema (migration `core_event_log`), outside Prisma's schema file:
 * Kysely reads and writes them, on the registry's transaction.
 */

/** `core.event`. `seq` is the order; `id` is what a consumer deduplicates on. */
export interface EventTable {
  seq: ColumnType<bigint, never, never>;
  id: ColumnType<string, never, never>;
  type: string;
  payload: ColumnType<unknown, string, never>;
  actor_user_id: number | null;
  operation_id: string | null;
  created_at: Generated<Date>;
}

/** `core.event_cursor`: the last event each consumer has finished with. */
export interface EventCursorTable {
  consumer: string;
  last_seq: ColumnType<bigint, bigint, bigint>;
  updated_at: Generated<Date>;
}

export interface EventLogDatabase {
  'core.event': EventTable;
  'core.event_cursor': EventCursorTable;
}

/** An event as written: what changed, who did it, through which operation. */
export interface NewEvent {
  type: EventType;
  payload: unknown;
  actorUserId: number | null;
  operationId: OperationId | null;
}

/** An event as read back. */
export interface LoggedEvent {
  seq: bigint;
  id: string;
  type: string;
  payload: unknown;
  actorUserId: number | null;
  operationId: string | null;
  createdAt: Date;
}

/**
 * Transaction-level advisory lock taken by every append. Held until commit, it makes `seq` follow
 * commit order: an event becomes visible only after every event with a lower `seq` has committed or
 * rolled back, so a reader that has seen `seq` n never later finds a committed event below n. The
 * price is that appends serialise; the lock is the last thing an operation takes, just before commit.
 * The key spells "REVIEWEV" in ASCII: no other lock in the product uses it.
 */
export const EVENT_LOG_LOCK_KEY = 0x5245_5649_4557_4556n;

/** Appends one event, inside the caller's transaction. Returns its position in the log. */
export async function appendEvent(db: Kysely<EventLogDatabase>, event: NewEvent): Promise<bigint> {
  // `select 1 from`: the function returns `void`, a type the raw-query driver cannot read back.
  await sql`select 1 from pg_advisory_xact_lock(${EVENT_LOG_LOCK_KEY})`.execute(db);
  const row = await db
    .insertInto('core.event')
    .values({
      type: event.type,
      payload: JSON.stringify(event.payload ?? null),
      actor_user_id: event.actorUserId,
      operation_id: event.operationId,
    })
    .returning('seq')
    .executeTakeFirstOrThrow();
  return row.seq;
}

/** Events after `afterSeq`, in log order, at most `limit`. */
export async function readEvents(
  db: Kysely<EventLogDatabase>,
  afterSeq: bigint,
  limit: number,
): Promise<LoggedEvent[]> {
  const rows = await db
    .selectFrom('core.event')
    .selectAll()
    .where('seq', '>', afterSeq)
    .orderBy('seq')
    .limit(limit)
    .execute();
  return rows.map((row) => ({
    seq: row.seq,
    id: row.id,
    type: row.type,
    payload: row.payload,
    actorUserId: row.actor_user_id,
    operationId: row.operation_id,
    createdAt: row.created_at,
  }));
}

/** Opens a transaction and hands over a Kysely bound to it (the host's, as for operations). */
export type EventLogTransaction = <T>(work: (db: Kysely<EventLogDatabase>) => Promise<T>) => Promise<T>;

/**
 * Handles one event. It may run twice for the same event (a batch that failed after it is read
 * again): it must leave the same state either way, keyed on `event.id` when it has outside effects.
 * Writes through `db` commit with the cursor.
 */
export type EventHandler = (event: LoggedEvent, db: Kysely<EventLogDatabase>) => Promise<void>;

export interface ConsumeOptions {
  /** Events handled per transaction. */
  batchSize: number;
}

/**
 * Hands the consumer the events after its cursor, then moves the cursor past them, in one
 * transaction: a crash or a throw midway leaves the cursor where it was, and the next call resumes
 * from there. The cursor row is locked for the batch, so two processes running the same consumer
 * take turns instead of handling the same events side by side. Returns how many events were handled.
 */
export async function consumeEvents(
  transaction: EventLogTransaction,
  consumer: string,
  handle: EventHandler,
  { batchSize }: ConsumeOptions,
): Promise<number> {
  return transaction(async (db) => {
    await db
      .insertInto('core.event_cursor')
      .values({ consumer, last_seq: 0n })
      .onConflict((conflict) => conflict.column('consumer').doNothing())
      .execute();
    const cursor = await db
      .selectFrom('core.event_cursor')
      .select('last_seq')
      .where('consumer', '=', consumer)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const events = await readEvents(db, cursor.last_seq, batchSize);
    for (const event of events) await handle(event, db);
    const last = events.at(-1);
    if (last !== undefined) {
      await db
        .updateTable('core.event_cursor')
        .set({ last_seq: last.seq, updated_at: sql<Date>`now()` })
        .where('consumer', '=', consumer)
        .execute();
    }
    return events.length;
  });
}
