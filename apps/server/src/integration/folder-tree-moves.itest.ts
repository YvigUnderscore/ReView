// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createFolder, kyselyOnTransaction, moveFolder, OperationError } from '@review/core-server';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import type { CoreDatabase } from '../operations/core-transaction.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * The folder path under many moves (phase 2b step 3): a property test on random move sequences
 * (every path equals its parent chain, whatever was accepted or refused), and the tree lock taken
 * by the path trigger for writers that do not go through the operations.
 */

let projectId = 0;

beforeAll(async () => {
  await loginAdmin(await createApp({ rateLimit: false }));
  const studio = await prisma.studio.findFirstOrThrow();
  const slug = `itest-moves-${String(Date.now())}`;
  projectId = (await prisma.project.create({ data: { studioId: studio.id, name: slug, slug } })).id;
});

const inTx = <T>(work: (db: ReturnType<typeof kyselyOnTransaction<CoreDatabase>>) => Promise<T>) =>
  prisma.$transaction((tx) => work(kyselyOnTransaction<CoreDatabase>(tx)));

/** Folders of the project whose path is not the chain of ids from its top folder (a cycle included). */
const brokenPaths = async (): Promise<number> => {
  const rows = await prisma.$queryRaw<{ broken: number }[]>`
    with recursive chain as (
      select id, id::text as expected from folder where parent_id is null and project_id = ${projectId}
      union all
      select f.id, chain.expected || '.' || f.id::text from folder f join chain on f.parent_id = chain.id
    )
    select count(*)::int as broken
      from folder f left join chain on chain.id = f.id
     where f.project_id = ${projectId} and (chain.id is null or chain.expected <> f.path::text)`;
  return rows[0]?.broken ?? -1;
};

/** Small seeded generator (mulberry32): a failing sequence replays from its seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The refusals a random move may meet; anything else is a failure. */
const EXPECTED_REFUSALS = new Set(['MOVE_INTO_SUBTREE', 'NAME_TAKEN', 'TREE_TOO_DEEP']);

describe('random move sequences', () => {
  it('keep every path equal to its parent chain', async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const next = random(seed);
      const pick = <T>(items: readonly T[]): T => {
        const item = items[Math.floor(next() * items.length)];
        if (item === undefined) throw new Error('empty pick');
        return item;
      };
      const ids: number[] = [];
      for (let index = 0; index < 12; index += 1) {
        const parentId = ids.length === 0 || next() < 0.3 ? null : pick(ids);
        const folder = await inTx((db) =>
          createFolder(db, {
            projectId,
            parentId,
            name: `s${String(seed)}-f${String(index)}`,
            createdById: null,
          }),
        );
        ids.push(folder.id);
      }
      let accepted = 0;
      for (let step = 0; step < 60; step += 1) {
        const id = pick(ids);
        const parentId = next() < 0.2 ? null : pick(ids);
        try {
          if ((await inTx((db) => moveFolder(db, id, parentId))).changed) accepted += 1;
        } catch (error) {
          if (!(error instanceof OperationError) || !EXPECTED_REFUSALS.has(error.code)) throw error;
        }
      }
      expect(accepted, `seed ${String(seed)}`).toBeGreaterThan(10);
      expect(await brokenPaths(), `seed ${String(seed)}`).toBe(0);
    }
  });
});

describe('the path trigger takes the tree lock', () => {
  // A into a child of B while B moves into A: the two updates lock different rows, so only the tree
  // lock makes the second see the first. (A into B itself is already serialised by the foreign key's
  // row lock on B.)
  it('stops a crossing move by a writer that skips the operations', async () => {
    const make = (name: string, parentId: number | null) =>
      inTx((db) => createFolder(db, { projectId, parentId, name, createdById: null }));
    const a = await make('raw-a', null);
    const b = await make('raw-b', null);
    const c = await make('raw-c', b.id);

    let firstMoved: () => void = () => undefined;
    const moved = new Promise<void>((resolve) => {
      firstMoved = resolve;
    });
    // A into C, held open for a moment after its update; B into A starts once the first has moved.
    const first = prisma.$transaction(
      async (tx) => {
        await tx.folder.update({ where: { id: a.id }, data: { parentId: c.id } });
        firstMoved();
        await tx.$executeRaw`select pg_sleep(0.3)`;
      },
      { timeout: 10_000 },
    );
    await moved;
    // Prisma's promises are lazy: `Promise.resolve` sends the query now, while the first is open.
    // Its outcome is kept as a value, so the refusal is not an unhandled rejection meanwhile.
    const second = Promise.resolve(
      prisma.folder.update({ where: { id: b.id }, data: { parentId: a.id } }),
    ).then(
      () => 'moved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    await expect(first).resolves.toBeUndefined();
    expect(await second).toMatch(/own subtree/);
    expect(await brokenPaths()).toBe(0);
  });
});
