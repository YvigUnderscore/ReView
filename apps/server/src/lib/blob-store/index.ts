// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { DelayedDeletionBlobStore, purgeDueDeletions, type PendingDeletion } from './delayed-deletion.js';
import { NotInBackupGuard, NotInBackupIndex } from './not-in-backup.js';
import type { BlobStore } from './port.js';
import { prismaDeletionLedger } from './prisma-deletion-ledger.js';
import { readNotInBackupMedia } from './prisma-not-in-backup-source.js';
import { s3BlobStoreFromEnv } from './s3-from-env.js';

/** The physical store: reached directly only by the purge of due deletions. */
const s3BlobStore = s3BlobStoreFromEnv();

/** Media whose file a restore did not bring back; read by the signer. */
export const notInBackupIndex = new NotInBackupIndex(readNotInBackupMedia);

/**
 * The process-wide object store, with the storage rules applied: deletions wait for the grace
 * delay, and files left out of the backup are never signed. Server and workers import this, typed
 * by the port; tests mock this module or hand a `MemoryBlobStore` to the code under test.
 */
export const blobStore: BlobStore = new NotInBackupGuard(
  new DelayedDeletionBlobStore(s3BlobStore, prismaDeletionLedger),
  notInBackupIndex,
);

/** Applies the deletions whose grace delay has run out (maintenance purge). */
export function purgePendingDeletions(opts: {
  now: Date;
  graceHours: number;
  onError?: (err: unknown, row: PendingDeletion) => void;
}): Promise<{ deleted: number; failed: number }> {
  return purgeDueDeletions(s3BlobStore, prismaDeletionLedger, opts);
}
