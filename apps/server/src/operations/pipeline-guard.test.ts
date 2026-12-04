// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { kyselyOnTransaction } from '@review/core-server';
import { describe, expect, it } from 'vitest';
import type { CoreDatabase, CoreTx } from './core-transaction.js';
import { assertFolderNotPipeline, assertMediaNotPipeline } from './pipeline-guard.js';

/**
 * The guard's decisions over answers given by hand; the SQL itself runs against PostgreSQL in
 * `folder-media-operations.itest.ts` ("the V2 pipeline keeps its folders and media").
 */

/** A transaction whose queries answer `managed` in turn, recording the SQL and parameters sent. */
function fakeTx(answers: boolean[]) {
  const sent: { sql: string; parameters: unknown[] }[] = [];
  const tx: CoreTx = {
    prisma: {} as CoreTx['prisma'],
    db: kyselyOnTransaction<CoreDatabase>({
      $executeRawUnsafe: () => Promise.resolve(0),
      $queryRawUnsafe: <T>(sql: string, ...parameters: unknown[]) => {
        sent.push({ sql, parameters });
        return Promise.resolve([{ managed: answers.shift() ?? false }] as T);
      },
    }),
  };
  return { tx, sent };
}

describe('pipeline guard', () => {
  it('lets a free folder through, and refuses one the pipeline owns', async () => {
    const free = fakeTx([false]);
    await expect(assertFolderNotPipeline(free.tx, 5)).resolves.toBeUndefined();
    expect(free.sent[0]?.sql).toMatch(/"Shot"/);
    expect(free.sent[0]?.parameters).toContain(5);

    const owned = fakeTx([true]);
    await expect(assertFolderNotPipeline(owned.tx, 5)).rejects.toMatchObject({
      status: 409,
      code: 'PIPELINE_MANAGED',
    });
  });

  it('checks a media, then the trashed folders its restore would revive', async () => {
    const free = fakeTx([false, false]);
    await expect(assertMediaNotPipeline(free.tx, 8)).resolves.toBeUndefined();
    expect(free.sent).toHaveLength(2);

    await expect(assertMediaNotPipeline(fakeTx([true]).tx, 8)).rejects.toMatchObject({
      code: 'PIPELINE_MANAGED',
    });
    await expect(assertMediaNotPipeline(fakeTx([false, true]).tx, 8)).rejects.toMatchObject({
      code: 'PIPELINE_MANAGED',
    });
  });
});
