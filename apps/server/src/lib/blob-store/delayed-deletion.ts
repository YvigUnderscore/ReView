// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { ForwardingBlobStore } from './forwarding-blob-store.js';
import { isBlobNotFound, type BlobRemoval, type BlobStore } from './port.js';

/** A deletion waiting for its grace delay. */
export interface PendingDeletion {
  id: number;
  key: string;
  /** `key` is a prefix: every object under it goes. */
  isPrefix: boolean;
  requestedAt: Date;
}

/** Where pending deletions are kept (a table in production, an array in tests). */
export interface PendingDeletionLedger {
  record(entries: readonly { key: string; isPrefix: boolean }[]): Promise<void>;
  /** The oldest deletions requested at or before `cutoff`, at most `limit`. */
  due(cutoff: Date, limit: number): Promise<PendingDeletion[]>;
  /** Forgets deletions that were applied (or found moot). */
  settle(ids: readonly number[]): Promise<void>;
}

/**
 * The deletion rule of the product: `remove` deletes nothing, it records the request. The objects
 * stay in the store for the grace delay, then `purgeDueDeletions` removes them.
 *
 * Why: the nightly backup dumps the database, then copies the objects the dump references, for
 * hours. An object deleted in between (a trash purge at 3 a.m.) is referenced by the dump and gone
 * from the store: the backup point is broken and nobody knows until a restore. With a delay longer
 * than a backup run, every object a run can list is still there when it copies it.
 *
 * `remove` never reports refused keys: a refusal can only happen at purge time, where the row stays
 * for the next pass.
 */
export class DelayedDeletionBlobStore extends ForwardingBlobStore {
  constructor(
    inner: BlobStore,
    private readonly ledger: PendingDeletionLedger,
  ) {
    super(inner);
  }

  override async remove(target: BlobRemoval): Promise<string[]> {
    if ('key' in target) await this.ledger.record([{ key: target.key, isPrefix: false }]);
    else if ('keys' in target) {
      if (target.keys.length > 0)
        await this.ledger.record(target.keys.map((key) => ({ key, isPrefix: false })));
    } else {
      // An empty prefix would be the whole bucket: never a deletion the product asks for.
      if (target.prefix.length === 0) throw new Error('Refusing to delete the whole bucket (empty prefix)');
      await this.ledger.record([{ key: target.prefix, isPrefix: true }]);
    }
    return [];
  }
}

/** Rows handled per purge pass: a backlog (first purge after a long outage) is caught up over several passes. */
export const PURGE_BATCH_ROWS = 2000;

const HOUR_MS = 3_600_000;

/** Whether an object written at `lastModified` predates the deletion request (unknown time = old). */
const predates = (lastModified: Date | undefined, requestedAt: Date): boolean =>
  lastModified === undefined || lastModified.getTime() <= requestedAt.getTime();

async function purgeKey(store: BlobStore, row: PendingDeletion): Promise<void> {
  let lastModified: Date | undefined;
  try {
    ({ lastModified } = await store.statObject(row.key));
  } catch (err) {
    if (isBlobNotFound(err)) return; // already gone: nothing to do
    throw err;
  }
  // Written again after the request (a re-upload at the same key): live data, kept.
  if (!predates(lastModified, row.requestedAt)) return;
  await store.remove({ key: row.key });
}

async function purgePrefix(store: BlobStore, row: PendingDeletion): Promise<void> {
  const keys: string[] = [];
  for await (const object of store.iterateObjects(row.key)) {
    // Objects added under the prefix during the grace delay are live data: kept.
    if (predates(object.lastModified, row.requestedAt)) keys.push(object.key);
  }
  if (keys.length === 0) return;
  const refused = await store.remove({ keys });
  if (refused.length > 0)
    // Context in fields, not in the message: a log is filtered on a field.
    throw Object.assign(new Error('The store refused keys under a deleted prefix'), {
      prefix: row.key,
      refused,
    });
}

/**
 * Applies every deletion requested more than `graceHours` before `now`, on the PHYSICAL store
 * (never the delayed one, which would only record them again).
 *
 * One failing row never blocks the others: it stays for the next pass and is counted in `failed`.
 * The comparison of a store's write time with a request time mixes two clocks (store and
 * database); a skew of minutes only matters for an object rewritten within minutes of its deletion
 * request, which the delay of hours makes harmless either way.
 */
export async function purgeDueDeletions(
  store: BlobStore,
  ledger: PendingDeletionLedger,
  opts: { now: Date; graceHours: number; onError?: (err: unknown, row: PendingDeletion) => void },
): Promise<{ deleted: number; failed: number }> {
  const cutoff = new Date(opts.now.getTime() - opts.graceHours * HOUR_MS);
  const due = await ledger.due(cutoff, PURGE_BATCH_ROWS);
  const done: number[] = [];
  let failed = 0;
  for (const row of due) {
    try {
      if (row.isPrefix) await purgePrefix(store, row);
      else await purgeKey(store, row);
      done.push(row.id);
    } catch (err) {
      failed += 1;
      opts.onError?.(err, row);
    }
  }
  await ledger.settle(done);
  return { deleted: done.length, failed };
}

/** In-memory ledger, for tests and the memory store. */
export class MemoryDeletionLedger implements PendingDeletionLedger {
  readonly rows: PendingDeletion[] = [];
  private nextId = 1;

  constructor(private readonly now: () => Date = () => new Date()) {}

  record(entries: readonly { key: string; isPrefix: boolean }[]): Promise<void> {
    for (const e of entries) this.rows.push({ id: this.nextId++, ...e, requestedAt: this.now() });
    return Promise.resolve();
  }

  due(cutoff: Date, limit: number): Promise<PendingDeletion[]> {
    return Promise.resolve(
      this.rows.filter((r) => r.requestedAt.getTime() <= cutoff.getTime()).slice(0, limit),
    );
  }

  settle(ids: readonly number[]): Promise<void> {
    const gone = new Set(ids);
    for (let i = this.rows.length - 1; i >= 0; i -= 1) {
      const row = this.rows[i];
      if (row && gone.has(row.id)) this.rows.splice(i, 1);
    }
    return Promise.resolve();
  }
}
