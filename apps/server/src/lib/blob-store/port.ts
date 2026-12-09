// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Readable } from 'node:stream';

/** A part already received by a multipart upload. */
export interface UploadedPart {
  partNumber: number;
  etag: string;
}

/** A listed object: key, size in bytes and time of its last write. */
export interface BlobListing {
  key: string;
  size: number;
  /** Last write, as the store reports it (the delayed purge keeps objects written after the request). */
  lastModified?: Date | undefined;
}

/** Stored object metadata. */
export interface BlobStat {
  size: number;
  contentType?: string | undefined;
  /** Last write, as the store reports it. */
  lastModified?: Date | undefined;
}

/** Whether a store error means "no such object" (a read or stat of a missing key). */
export function isBlobNotFound(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
}

/**
 * What a deletion targets: one key, a batch of keys, or every object under a prefix.
 *
 * The three shapes go through the same port method on purpose: every object deletion of the
 * product passes through `BlobStore.remove`, so delayed deletion (a grace delay longer than a
 * backup run) is one change in one place.
 */
export type BlobRemoval = { key: string } | { keys: readonly string[] } | { prefix: string };

/**
 * Object storage port. Everything the server and the workers do with stored files (media
 * originals, derivatives, attachments, avatars) goes through it; only the S3 adapter talks to
 * the S3 SDK.
 *
 * Bytes never transit through the API for uploads and plain reads: the browser receives
 * presigned URLs and talks to the store directly.
 */
export interface BlobStore {
  /** Whether the bucket answers (admin health). */
  ping(): Promise<boolean>;
  /** Creates the bucket if missing and applies its CORS rules (startup, idempotent). */
  ensureBucket(): Promise<void>;

  /** Presigned single-request upload URL (browser → store). */
  getPresignedPutUrl(key: string, contentType: string, ttlSeconds?: number): Promise<string>;
  /** Starts a resumable multipart upload; returns its upload id. */
  createMultipartUpload(key: string, contentType: string): Promise<string>;
  /** Presigned URLs for a batch of parts (browser → store). */
  getPresignedPartUrls(
    key: string,
    uploadId: string,
    partNumbers: number[],
    ttlSeconds?: number,
  ): Promise<{ partNumber: number; url: string }[]>;
  /** Parts already received: the source of truth for resuming after a cut. */
  listUploadedParts(key: string, uploadId: string): Promise<UploadedPart[]>;
  completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]): Promise<void>;
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;

  /** Server-side copy, without the bytes passing through the caller. */
  copyObject(srcKey: string, destKey: string): Promise<void>;
  /** Rewrites the stored content type of an object (finalization of a presigned PUT). */
  setObjectContentType(key: string, contentType: string): Promise<void>;

  /**
   * Presigned read URL. The response type is forced (derived from the key when omitted) and the
   * URL is stable for a time slice, so the browser cache keeps working.
   */
  getPresignedGetUrl(key: string, ttlSeconds?: number, contentTypeOverride?: string): Promise<string>;
  /** Forgets the memoized read URL of a key rewritten outside the store (browser upload). */
  forgetPresignedUrl(key: string): void;

  putObject(key: string, body: Buffer | Readable, contentType: string): Promise<void>;
  /** Sends a local file (worker derivatives). */
  uploadFile(key: string, srcPath: string, contentType: string): Promise<void>;
  getObjectStream(key: string): Promise<Readable>;
  /** Whole object in memory: only for contents of bounded size. */
  getObjectBuffer(key: string): Promise<Buffer>;
  /** First `length` bytes (magic-byte validation). */
  getObjectHeader(key: string, length?: number): Promise<Buffer>;
  /** Downloads an object to a local file (workers). */
  downloadToFile(key: string, destPath: string): Promise<void>;
  statObject(key: string): Promise<BlobStat>;
  /** Every object, optionally under a prefix (storage map, admin). */
  iterateObjects(prefix?: string): AsyncGenerator<BlobListing>;

  /**
   * The single deletion entry point.
   *
   * The process-wide store (`index.ts`) records the deletion and applies it only after the grace
   * delay (`delayed-deletion.ts`): an object a backup run has started to copy stays readable until
   * the run ends. Only the purge of due deletions reaches the adapter's own `remove`.
   *
   * - `{ key }`: one object; a store failure is thrown.
   * - `{ keys }`: a batch; returns the keys the store refused instead of throwing, so the caller
   *   can queue a retry of exactly those. A transport failure is still thrown.
   * - `{ prefix }`: every object under the prefix (a whole media or version).
   *
   * Returns the refused keys (always empty for `key` and `prefix`).
   */
  remove(target: BlobRemoval): Promise<string[]>;
}
