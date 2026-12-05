// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describeJobQueueContract } from '@review/core-server/testing';
import { env } from '../config/env.js';
import { createPgBossJobQueue } from '../lib/job-queue/pg-boss-job-queue.js';
import { prisma } from '../lib/prisma.js';

/** Thrown to make Prisma roll the transaction back; caught right after. */
class Rollback extends Error {}

/**
 * The `JobQueue` contract on the pg-boss adapter, against the integration database (dropped and
 * created again before each run, pg-boss's schema with it). Same suite as the BullMQ adapter.
 */
describeJobQueueContract('pg-boss', {
  create: () => Promise.resolve(createPgBossJobQueue({ connectionString: env.DATABASE_URL })),
  transaction: {
    async run(body, outcome) {
      try {
        await prisma.$transaction(async (tx) => {
          await body({
            async executeSql(text, values) {
              return { rows: await tx.$queryRawUnsafe<unknown[]>(text, ...values) };
            },
          });
          if (outcome === 'rollback') throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }
    },
  },
});
