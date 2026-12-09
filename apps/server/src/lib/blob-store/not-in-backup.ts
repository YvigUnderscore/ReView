// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { AppError } from '../errors.js';
import { ForwardingBlobStore } from './forwarding-blob-store.js';
import { blobKeys } from './keys.js';
import type { BlobStore } from './port.js';

/** Error code the client translates into "This file is not in the backup". */
export const NOT_IN_BACKUP_CODE = 'MEDIA_NOT_IN_BACKUP';

/** Thrown by the signer for a file a restore did not bring back. 410: it existed, it is gone. */
export function notInBackupError(): AppError {
  return new AppError('This file is not in the backup', 410, NOT_IN_BACKUP_CODE);
}

/** What a restore left out of one media: the files of `notInBackup` media, as the database names them. */
export interface NotInBackupMedia {
  id: number;
  storageKey: string;
  /** The proxy that stands in for an original deleted before originals were kept. */
  masterKey?: string | null | undefined;
  /** Frames folder of an image sequence. */
  sequencePrefix?: string | null | undefined;
}

/** Media flagged `notInBackup`, read from the database. */
export type NotInBackupSource = () => Promise<NotInBackupMedia[]>;

/** How long a process trusts its list of flagged media before reading it again. */
export const NOT_IN_BACKUP_REFRESH_MS = 60_000;

/**
 * The keys a restore did not bring back. A media is flagged by the restore, which runs on an
 * empty stack before the servers start; the list is read at the first signature, then again every
 * minute. It is almost always empty, so the check costs a set lookup.
 */
export class NotInBackupIndex {
  private exact = new Set<string>();
  private prefixes: string[] = [];
  private derivedOf = new Set<number>();
  private loadedAt = -Infinity;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly source: NotInBackupSource,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Forgets the list: the next check reads it again (after a flag change in this process). */
  invalidate(): void {
    this.loadedAt = -Infinity;
  }

  /** Whether `key` belongs to a file the backup left out. */
  async refuses(key: string): Promise<boolean> {
    if (this.clock() - this.loadedAt >= NOT_IN_BACKUP_REFRESH_MS) await this.reload();
    if (this.exact.has(key)) return true;
    if (this.prefixes.some((p) => key.startsWith(p))) return true;
    // A rebuildable preview of a flagged media (proxy, HLS…) left with its original; its thumbnail did not.
    const match = /^derived\/(\d+)\//.exec(key);
    return match !== null && this.derivedOf.has(Number(match[1])) && blobKeys.isRebuildableDerived(key);
  }

  private reload(): Promise<void> {
    this.loading ??= this.source()
      .then((media) => {
        this.exact = new Set();
        this.prefixes = [];
        this.derivedOf = new Set();
        for (const m of media) {
          this.exact.add(m.storageKey);
          if (m.masterKey) this.exact.add(m.masterKey);
          if (m.sequencePrefix)
            this.prefixes.push(m.sequencePrefix.endsWith('/') ? m.sequencePrefix : `${m.sequencePrefix}/`);
          this.derivedOf.add(m.id);
        }
        this.loadedAt = this.clock();
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }
}

/**
 * Every read URL goes through here: a file the backup left out is never signed. The browser would
 * otherwise receive a link to nothing and show a broken player; the review shows a plain message
 * instead, from the media's `notInBackup` flag, and keeps its comments.
 */
export class NotInBackupGuard extends ForwardingBlobStore {
  constructor(
    inner: BlobStore,
    private readonly index: NotInBackupIndex,
  ) {
    super(inner);
  }

  override async getPresignedGetUrl(
    key: string,
    ttlSeconds?: number,
    contentTypeOverride?: string,
  ): Promise<string> {
    if (await this.index.refuses(key)) throw notInBackupError();
    return this.inner.getPresignedGetUrl(key, ttlSeconds, contentTypeOverride);
  }
}

/** Whether `err` is the signer's refusal of a file left out of the backup. */
export function isNotInBackupError(err: unknown): boolean {
  return err instanceof AppError && err.code === NOT_IN_BACKUP_CODE;
}

/**
 * A signature that may be refused because the backup left the file out: `null` instead of the
 * refusal. For the screens that list or open a media, which show the "not in the backup" message
 * from the media's flag rather than fail the whole page.
 */
export function urlUnlessNotInBackup(signing: Promise<string>): Promise<string | null> {
  return signing.catch((err: unknown) => {
    if (isNotInBackupError(err)) return null;
    throw err;
  });
}
