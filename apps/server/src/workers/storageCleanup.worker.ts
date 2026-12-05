// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Worker } from 'bullmq';
import { redisConnectionOptions } from '../lib/redis.js';
import { QUEUE_NAMES, type StorageCleanupJobData } from '../lib/queues.js';
import { blobStore } from '../lib/blob-store/index.js';
import { logger } from '../lib/logger.js';
import { registerWorkerShutdown } from './shutdown.js';

/**
 * Storage cleanup worker (retries orphaned MinIO objects).
 *
 * Fed by `enqueueStorageCleanup` (lib/trash) when an object deletion
 * fails AFTER the DB commit: the database is already consistent, all that remains is to remove
 * the orphaned object. Any error is propagated, so BullMQ retries (attempts + backoff).
 * Deletion is idempotent (removing a key that is already absent does not fail).
 */
export const storageCleanupWorker = new Worker<StorageCleanupJobData, void, string>(
  QUEUE_NAMES.STORAGE_CLEANUP,
  async (job) => {
    for (const key of job.data.keys ?? []) {
      await blobStore.remove({ key });
    }
    for (const prefix of job.data.prefixes ?? []) {
      await blobStore.remove({ prefix });
    }
  },
  { connection: redisConnectionOptions, autorun: false, concurrency: 2 },
);

storageCleanupWorker.on('completed', (job) =>
  logger.info(
    `[storageCleanup.worker] ✓ ${job.data.keys?.length ?? 0} key(s) / ${job.data.prefixes?.length ?? 0} prefix(es)`,
  ),
);
storageCleanupWorker.on('failed', (_job, err) =>
  logger.warn({ err }, '[storageCleanup.worker] ✗ (will be retried)'),
);

/** Starts the worker (called from the main worker process). */
export function startStorageCleanupWorker(): void {
  // The worker loop lives as long as the process: nothing to wait for here.
  void storageCleanupWorker.run();
  registerWorkerShutdown('storageCleanup.worker', storageCleanupWorker);
  logger.info('[storageCleanup.worker] started.');
}
