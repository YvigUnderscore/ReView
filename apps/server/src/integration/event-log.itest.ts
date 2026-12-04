// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { appendEvent, consumeEvents, type EventLogTransaction, readEvents } from '@review/core-server';
import { sql } from 'kysely';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../app.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { defineCoreOperation } from '../operations/core-transaction.js';
import { eventLogTransaction } from '../operations/host.js';
import { buildRbacFixture, type RbacFixture } from './rbacFixture.js';

/**
 * The event log on PostgreSQL: commit order, atomicity with the operation, and resumable consumers.
 * Each test reads only the events it wrote (a per-test type), so the suite tolerates a shared log.
 */

const transaction: EventLogTransaction = eventLogTransaction(prisma);
let run = 0;
/** A fresh event type per test: `itest.r<run>x<n>Happened`. */
const freshType = () => {
  run += 1;
  return `itest.r${Date.now().toString(36)}x${String(run)}Happened` as const;
};

/** Every event of a type, in log order. */
const eventsOfType = (type: string) =>
  transaction(async (db) => {
    const all = await readEvents(db, 0n, 100_000);
    return all.filter((event) => event.type === type);
  });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('event log — commit order', () => {
  it('gives seq in commit order, so a cursor reader never skips an event committed late', async () => {
    const type = freshType();
    const writers = 24;
    const committed: bigint[] = [];
    const seenByReader: bigint[] = [];
    let writing = true;

    // The reader follows the log as a consumer would: from the last seq it saw, never looking back.
    // It starts from the end of the log as it is before any writer begins.
    const start = await transaction(async (db) => {
      const rows = await sql<{ seq: bigint | null }>`select max(seq) as seq from core.event`.execute(db);
      return rows.rows[0]?.seq ?? 0n;
    });
    const highestCommitted = () => committed.reduce((high, seq) => (seq > high ? seq : high), 0n);
    const reader = (async () => {
      let after = start;
      while (writing || after < highestCommitted()) {
        const batch = await transaction((db) => readEvents(db, after, 1000));
        for (const event of batch) if (event.type === type) seenByReader.push(event.seq);
        after = batch.at(-1)?.seq ?? after;
        await pause(2);
      }
    })();

    await Promise.all(
      Array.from({ length: writers }, async (_, index) => {
        const seq = await transaction(async (db) => {
          const appended = await appendEvent(db, {
            type,
            payload: { index },
            actorUserId: null,
            operationId: null,
          });
          // Hold the transaction open a little after appending, in an order unrelated to `seq`.
          // `select 1 from`: Prisma's raw query cannot read the `void` that `pg_sleep` returns.
          await sql`select 1 from pg_sleep(${((index * 7) % 5) / 1000})`.execute(db);
          return appended;
        });
        committed.push(seq);
      }),
    );
    writing = false;
    await reader;

    // The reader saw every committed event, in ascending order: none committed behind its cursor.
    // (Without the append lock, a writer holding a lower seq commits after a higher one is read.)
    const ascending = (list: bigint[]) => [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(seenByReader).toEqual(ascending(seenByReader));
    expect(seenByReader).toEqual(ascending(committed));
  });

  it('appends within the latency budget', async () => {
    const type = freshType();
    const rounds = 100;
    const started = performance.now();
    for (let index = 0; index < rounds; index += 1) {
      await transaction((db) =>
        appendEvent(db, { type, payload: { index }, actorUserId: null, operationId: null }),
      );
    }
    const perEventMs = (performance.now() - started) / rounds;
    logger.info({ perEventMs }, 'Event log append latency (transaction included)');
    // The budget is 2 ms for the append itself; a whole transaction round trip per event is measured
    // here, so the ceiling is loose: it catches a lock or index regression, not jitter.
    expect(perEventMs).toBeLessThan(25);
  });
});

describe('event log — consumers', () => {
  it('resumes after a crash, and an idempotent handler ends in the same state under double delivery', async () => {
    const type = freshType();
    const consumer = `itest-${type}`;
    for (let index = 1; index <= 5; index += 1) {
      await transaction((db) =>
        appendEvent(db, { type, payload: { index }, actorUserId: null, operationId: null }),
      );
    }
    const ours = (await eventsOfType(type)).map((event) => event.id);
    // Start the consumer just before our events.
    const first = (await eventsOfType(type))[0];
    if (first === undefined) throw new Error('no event appended');
    await prisma.$executeRawUnsafe(
      'insert into core.event_cursor (consumer, last_seq) values ($1, $2)',
      consumer,
      first.seq - 1n,
    );

    // An outside effect keyed on the event id (a set): delivering twice changes nothing.
    const delivered = new Set<string>();
    let deliveries = 0;
    const handle = (crashAt?: number) => async (event: { id: string; type: string; payload: unknown }) => {
      if (event.type !== type) return;
      deliveries += 1;
      delivered.add(event.id);
      const { index } = z.object({ index: z.number() }).parse(event.payload);
      if (index === crashAt) throw new Error('process killed');
      await Promise.resolve();
    };

    await expect(consumeEvents(transaction, consumer, handle(3), { batchSize: 10 })).rejects.toThrow(
      'process killed',
    );
    // The cursor did not move: the batch is handed over again, events 1–3 a second time.
    while ((await consumeEvents(transaction, consumer, handle(), { batchSize: 2 })) > 0) {
      // Small batches: the resumed run goes through several commits of the cursor.
    }

    expect(deliveries).toBe(3 + 5);
    expect([...delivered].sort()).toEqual([...ours].sort());
    const cursor = await prisma.$queryRawUnsafe<{ last_seq: bigint }[]>(
      'select last_seq from core.event_cursor where consumer = $1',
      consumer,
    );
    expect(cursor[0]?.last_seq).toBeGreaterThanOrEqual((await eventsOfType(type)).at(-1)?.seq ?? 0n);
  });
});

const touched = 'testing.shotNoted';
const failedAfter = 'testing.shotNotedThenFailed';

const shotProject = async (id: number, tx: { shot: typeof prisma.shot }): Promise<number | null> =>
  (await tx.shot.findUnique({ where: { id }, select: { projectId: true } }))?.projectId ?? null;

const noteShot = defineCoreOperation({
  id: 'testing.noteShot',
  summary: 'Write a note on a shot (integration test only)',
  input: z.object({ id: z.coerce.number().int().positive(), note: z.string().min(1) }),
  output: z.object({ id: z.number() }),
  scope: 'shots:write',
  access: { kind: 'project', intent: 'write', project: (input, tx) => shotProject(input.id, tx.prisma) },
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: { type: touched, payload: z.object({ id: z.number(), note: z.string() }) },
  rest: { method: 'POST', path: '/api/v1/testing/shots/:id/note' },
  handler: async ({ input, tx, emit }) => {
    await tx.prisma.shot.update({ where: { id: input.id }, data: { description: input.note } });
    emit({ id: input.id, note: input.note });
    return { id: input.id };
  },
});

/** Runs `noteShot` (whose event is written at once, in the shared transaction), then fails. */
const noteThenFail = defineCoreOperation({
  id: 'testing.noteShotThenFail',
  summary: 'Note a shot through a nested operation, then fail (integration test only)',
  input: z.object({ id: z.coerce.number().int().positive(), note: z.string().min(1) }),
  output: z.object({ id: z.number() }),
  scope: 'shots:write',
  access: { kind: 'project', intent: 'write', project: (input, tx) => shotProject(input.id, tx.prisma) },
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: { type: failedAfter, payload: z.object({ id: z.number() }) },
  rest: { method: 'POST', path: '/api/v1/testing/shots/:id/note-then-fail' },
  handler: async ({ input, run }) => {
    await run(noteShot, input);
    throw new Error('failing on purpose after the nested event was written');
  },
});

const app = await createApp({
  rateLimit: false,
  extraOperations: [noteShot, noteThenFail],
  extraEventTypes: [touched, failedAfter],
});

describe('event log — operations', () => {
  let fixture: RbacFixture;

  beforeAll(async () => {
    fixture = await buildRbacFixture(app);
  });

  const post = (path: string, body: object) =>
    request(app)
      .post(`/api/v1/testing/shots/${String(fixture.shotA)}/${path}`)
      .set({ Authorization: `Bearer ${fixture.tokens.artist}` })
      .send(body);

  const notedWith = async (marker: string) =>
    (await eventsOfType(touched)).filter((event) => (event.payload as { note?: string }).note === marker);

  it('writes the event of a committed operation, with its actor and operation', async () => {
    const marker = `kept ${Date.now().toString(36)}`;
    expect((await post('note', { note: marker })).status).toBe(200);
    const events = await notedWith(marker);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      payload: { id: fixture.shotA, note: marker },
      actorUserId: fixture.userIds.artist,
      operationId: 'testing.noteShot',
    });
  });

  it('rolls back an event already written when the operation around it fails', async () => {
    const marker = `lost ${Date.now().toString(36)}`;
    expect((await post('note-then-fail', { note: marker })).status).toBe(500);
    expect(await notedWith(marker)).toEqual([]);
    const stored = await prisma.shot.findUniqueOrThrow({ where: { id: fixture.shotA } });
    expect(stored.description).not.toBe(marker);
  });
});
