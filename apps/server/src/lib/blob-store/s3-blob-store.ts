// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWriteStream, createReadStream } from 'node:fs';
import { logger } from '../logger.js';
import { safeUploadContentType } from '../uploadContentType.js';
import type { BlobListing, BlobRemoval, BlobStat, BlobStore, UploadedPart } from './port.js';
import { defaultGetTtl, responseTypeFromKey } from './read-policy.js';

/**
 * Width of the slice during which a presigned read URL does not change.
 *
 * Without it, every response carried a fresh signature: the browser saw a different URL and re-downloaded
 * the thumbnail or avatar it already had cached. A page of a hundred shots therefore reloaded a hundred JPEGs
 * on every navigation.
 */
export const PRESIGN_WINDOW_SECONDS = 600;

/**
 * Cap on memoized URLs (FIFO eviction). Bounds the memory of a burst of lists: beyond it, the oldest entries
 * lose their cache benefit, never their correctness.
 */
export const PRESIGN_CACHE_MAX = 5000;

/**
 * Maximum number of keys a `DeleteObjects` call accepts (S3 protocol cap). Beyond it, the
 * list is split into slices of this size.
 */
export const DELETE_OBJECTS_BATCH = 1000;

/** Connection settings of the S3 adapter (read from the environment by `blob-store/index.ts`). */
export interface S3BlobStoreConfig {
  bucket: string;
  region: string;
  /** Endpoint the server and the workers reach. */
  endpoint: string;
  /** Endpoint the browser reaches, used to sign presigned URLs; defaults to `endpoint`. */
  publicEndpoint?: string | undefined;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  /** Origins allowed by the bucket CORS rules: `*` or a comma-separated list. */
  corsOrigin: string;
}

/**
 * `BlobStore` adapter for any S3-compatible store: the only module that talks to the S3 SDK
 * (`scripts/check-blob-store-boundary.mjs` enforces it).
 *
 * v2 principle: no file touches the filesystem of the application server.
 *  - Upload: presigned PUT URL: the browser writes directly to the store (non-blocking).
 *  - Serving: presigned GET URL: the browser reads directly from the store.
 * The backend only handles headers (magic-byte validation at finalization).
 */
export class S3BlobStore implements BlobStore {
  private client: S3Client;
  // Separate client signing with the public endpoint (as seen by the browser), often different from the internal endpoint.
  private publicClient: S3Client;
  private bucket: string;
  private corsOrigin: string;
  /**
   * Presigned read URLs already computed for the current slice.
   * The promise is memoized: two concurrent lists requesting the same thumbnail
   * share one signature instead of computing two.
   */
  private presignCache = new Map<string, { objectKey: string; url: Promise<string> }>();
  private presignSlot = -1;

  constructor(config: S3BlobStoreConfig) {
    this.bucket = config.bucket;
    this.corsOrigin = config.corsOrigin;
    const common = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      // The SDK default (`WHEN_SUPPORTED`) adds CRC checksums, and aws-chunked trailers on streamed
      // uploads, that self-hosted S3 stores may reject; send a checksum only where S3 requires one.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    } as const;
    this.client = new S3Client({ ...common, endpoint: config.endpoint });
    this.publicClient = new S3Client({ ...common, endpoint: config.publicEndpoint ?? config.endpoint });
  }

  /** Checks access to the bucket (store health for the admin). */
  async ping(): Promise<boolean> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return true;
    } catch {
      return false;
    }
  }

  /** Idempotent bucket creation at startup, plus CORS configuration. */
  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      logger.info(`[Storage] bucket "${this.bucket}" created.`);
    }
    await this.ensureCors();
  }

  /**
   * Configures the bucket's CORS: required for direct browser access
   *  - presigned PUT uploads (avatars, attachments, PDF documents);
   *  - cross-origin fetch of assets (model-viewer loads GLBs via fetch/XHR).
   * Allowed origins follow CORS_ORIGIN (frontend). Non-blocking on failure.
   */
  private async ensureCors(): Promise<void> {
    const origins =
      this.corsOrigin === '*'
        ? ['*']
        : this.corsOrigin
            .split(',')
            .map((o) => o.trim())
            .filter(Boolean);
    try {
      await this.client.send(
        new PutBucketCorsCommand({
          Bucket: this.bucket,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedHeaders: ['*'],
                AllowedMethods: ['GET', 'HEAD', 'PUT'],
                AllowedOrigins: origins,
                ExposeHeaders: ['ETag', 'Content-Length', 'Content-Type'],
                MaxAgeSeconds: 3600,
              },
            ],
          },
        }),
      );
      logger.info(`[Storage] CORS configured for ${origins.join(', ')}.`);
    } catch (err) {
      logger.warn(`[Storage] CORS configuration skipped: ${(err as Error).message}`);
    }
  }

  /**
   * Presigned URL for direct browser-to-store upload.
   *
   * The `Content-Type` comes from the client: it is brought back to a harmless value (see
   * `lib/uploadContentType`) because objects are served from the app's origin.
   * ⚠ This type is **not** binding: the S3 presigner only signs `host` (`X-Amz-SignedHeaders=host`), so the
   * browser remains free to send another header. The definitive type is fixed server-side by
   * `setObjectContentType` (called at finalization), and active rendering is in any case neutralized by the
   * `sandbox` CSP set on the storage path (see `nginx/nginx.conf`).
   */
  async getPresignedPutUrl(key: string, contentType: string, ttlSeconds = 900): Promise<string> {
    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: safeUploadContentType(contentType),
    });
    return getSignedUrl(this.publicClient, cmd, { expiresIn: ttlSeconds });
  }

  // ── Resumable multipart upload (37.A) ─────────────────────────────────────

  /** Starts an S3 multipart upload and returns its UploadId. */
  async createMultipartUpload(key: string, contentType: string): Promise<string> {
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: safeUploadContentType(contentType),
      }),
    );
    return res.UploadId!;
  }

  /** Presigned PUT URLs for a batch of parts (browser to store). */
  async getPresignedPartUrls(
    key: string,
    uploadId: string,
    partNumbers: number[],
    ttlSeconds = 3600,
  ): Promise<{ partNumber: number; url: string }[]> {
    return Promise.all(
      partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await getSignedUrl(
          this.publicClient,
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
          }),
          { expiresIn: ttlSeconds },
        ),
      })),
    );
  }

  /** Parts already received (source of truth for resuming after a cut). */
  async listUploadedParts(key: string, uploadId: string): Promise<UploadedPart[]> {
    const out: UploadedPart[] = [];
    let marker: string | undefined;
    do {
      const res = await this.client.send(
        new ListPartsCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumberMarker: marker,
        }),
      );
      for (const p of res.Parts ?? []) out.push({ partNumber: p.PartNumber!, etag: p.ETag! });
      marker = res.IsTruncated ? res.NextPartNumberMarker : undefined;
    } while (marker);
    return out;
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]): Promise<void> {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts
            .slice()
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
    this.forgetPresignedUrl(key);
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }),
    );
  }

  /** Server-to-server copy (dedup 37.B: "instant upload" of content already present). */
  async copyObject(srcKey: string, destKey: string): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: destKey,
        CopySource: `${this.bucket}/${encodeURIComponent(srcKey).replace(/%2F/g, '/')}`,
      }),
    );
    this.forgetPresignedUrl(destKey);
  }

  /**
   * Rewrites the `Content-Type` of an already stored object, without copying the bytes on the client side
   * (`CopyObject` onto itself + `MetadataDirective: REPLACE`).
   *
   * Essential for upload by presigned PUT: the `ContentType` passed to the signature is **not part of the signed
   * headers** (`X-Amz-SignedHeaders=host`), so the browser may send any type it wants. It is here, server-side,
   * that the type actually stored is fixed. Not needed for multipart upload, whose type is set by
   * `CreateMultipartUpload`: a server call there is authoritative.
   */
  async setObjectContentType(key: string, contentType: string): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: key,
        CopySource: `${this.bucket}/${encodeURIComponent(key).replace(/%2F/g, '/')}`,
        ContentType: safeUploadContentType(contentType),
        MetadataDirective: 'REPLACE',
      }),
    );
    this.forgetPresignedUrl(key);
  }

  /**
   * Presigned URL for direct serving (read) of a media.
   *
   * `contentTypeOverride` forces the `Content-Type` of the RESPONSE, whatever the stored type. Essential wherever the
   * object has no server pass after upload (attachments, avatars, logo, documentation PDFs): the type uploaded there
   * comes from the browser and is therefore not reliable. The parameter travels in the signature: the client can
   * neither remove nor change it without invalidating the URL.
   *
   * **Without an explicit type, the type is derived from the key** (`responseTypeFromKey`): forcing nothing meant
   * serving the object with the type its uploader had chosen, and the four surfaces that have no server pass after
   * upload did just that. Likewise, an omitted `ttlSeconds` takes the duration that suits the nature of the content
   * (`defaultGetTtl`), not one hour for everyone.
   *
   * The URL is **stable for a slice of `PRESIGN_WINDOW_SECONDS`**: with the same key, forced type and duration, two
   * calls return the same string, so the browser reuses its cache instead of re-downloading. Stability also holds
   * across processes (API and worker) because the signing date is pinned to the start of the slice and not taken at
   * the moment of the call.
   */
  async getPresignedGetUrl(key: string, ttlSeconds?: number, contentTypeOverride?: string): Promise<string> {
    const ttl = ttlSeconds ?? defaultGetTtl(key);
    const imposed = contentTypeOverride ?? responseTypeFromKey(key);
    const slot = Math.floor(Date.now() / 1000 / PRESIGN_WINDOW_SECONDS);
    // Slice change: none of these URLs will be reproduced again, so we start empty.
    if (slot !== this.presignSlot) {
      this.presignCache.clear();
      this.presignSlot = slot;
    }
    // Unambiguous key: a forced type or a file name may contain any character, so the three fields are
    // serialized rather than concatenated. The RESOLVED values: asking for the default or asking for it
    // explicitly is the same URL, which must not be signed twice.
    const cacheKey = JSON.stringify([ttl, imposed, key]);
    const hit = this.presignCache.get(cacheKey);
    if (hit) return hit.url;

    const url = this.signGetUrl(key, ttl, slot, imposed);
    this.presignCache.set(cacheKey, { objectKey: key, url });
    // A failed signature must not stay memoized, and waiting for the rejection here avoids an
    // "unhandled rejection" if the caller has already handled the error.
    void url.catch(() => {
      if (this.presignCache.get(cacheKey)?.url === url) this.presignCache.delete(cacheKey);
    });
    while (this.presignCache.size > PRESIGN_CACHE_MAX) {
      const oldest = this.presignCache.keys().next();
      if (oldest.done) break;
      this.presignCache.delete(oldest.value);
    }
    return url;
  }

  /**
   * Signs a read, dated at the start of slice `slot`.
   *
   * The requested validity is extended by the slice width: a URL returned at the very end of a slice stays valid at
   * least as long as the caller asked for, so memoization never shortens the lifetime of a link.
   */
  private signGetUrl(key: string, ttlSeconds: number, slot: number, contentType: string): Promise<string> {
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      // Second filter: even a type explicitly passed by a caller may come from the client (attachment,
      // board file), so it goes through the allowlist again.
      ResponseContentType: safeUploadContentType(contentType),
    });
    return getSignedUrl(this.publicClient, cmd, {
      expiresIn: ttlSeconds + PRESIGN_WINDOW_SECONDS,
      signingDate: new Date(slot * PRESIGN_WINDOW_SECONDS * 1000),
    });
  }

  /**
   * Forgets the memoized URL of an object.
   *
   * To be called after any rewrite of an object **under the same key** done outside this service: typically a browser
   * upload via presigned URL (avatar, entity thumbnail). Without it, the returned URL would stay identical until the
   * end of the slice, so the browser would keep displaying the old image from its cache.
   * Writes that go through this service (`putObject`, `copyObject`, `setObjectContentType`, deletions) forget
   * automatically.
   */
  forgetPresignedUrl(key: string): void {
    for (const [cacheKey, entry] of this.presignCache) {
      if (entry.objectKey === key) this.presignCache.delete(cacheKey);
    }
  }

  /** Prefix variant, for bulk deletions (a whole media, a whole version). */
  private forgetPresignedPrefix(prefix: string): void {
    for (const [cacheKey, entry] of this.presignCache) {
      if (entry.objectKey.startsWith(prefix)) this.presignCache.delete(cacheKey);
    }
  }

  /**
   * Server write to the store (avatars, derivatives generated by the workers).
   *
   * The type goes through the same allowlist as the other write paths: "server" does not mean "trusted". An attachment
   * or a media fetched from a ShotGrid site arrives here with the `Content-Type` announced by that site: `text/html` or
   * `image/svg+xml` are therefore possible, and the object is served from the application's origin. The types actually
   * produced by the workers (mp4, jpeg, HLS playlists) are in the list; binary formats (GLB, splat masks) fall, as they
   * should, to `application/octet-stream`.
   */
  async putObject(key: string, body: Buffer | Readable, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: safeUploadContentType(contentType),
      }),
    );
    // The worker rewrites a thumbnail under the same key: without this forgetting, the card would keep
    // displaying the old image until the end of the slice.
    this.forgetPresignedUrl(key);
  }

  /** Streamed read of an object. */
  async getObjectStream(key: string): Promise<Readable> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return res.Body as Readable;
  }

  /**
   * Whole object in memory. Reserved for contents whose size is under control (thumbnails, sends to a third-party API
   * that requires a single body): for anything that may be heavy, prefer `getObjectStream` or `downloadToFile`.
   */
  async getObjectBuffer(key: string): Promise<Buffer> {
    const stream = await this.getObjectStream(key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  /** Reads the first `length` bytes of an object (magic-byte validation). */
  async getObjectHeader(key: string, length = 32): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${length - 1}` }),
    );
    const stream = res.Body as Readable;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  /** Downloads an object to a local file (used by the workers). */
  async downloadToFile(key: string, destPath: string): Promise<void> {
    const stream = await this.getObjectStream(key);
    await pipeline(stream, createWriteStream(destPath));
  }

  /** Sends a local file to the store (derivatives generated by the workers). */
  async uploadFile(key: string, srcPath: string, contentType: string): Promise<void> {
    await this.putObject(key, createReadStream(srcPath), contentType);
  }

  /** Object metadata (size, contentType, last write). */
  async statObject(key: string): Promise<BlobStat> {
    const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    return { size: res.ContentLength ?? 0, contentType: res.ContentType, lastModified: res.LastModified };
  }

  async remove(target: BlobRemoval): Promise<string[]> {
    if ('key' in target) {
      await this.deleteObject(target.key);
      return [];
    }
    if ('keys' in target) return this.deleteObjects(target.keys);
    await this.deletePrefix(target.prefix);
    return [];
  }

  private async deleteObject(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    this.forgetPresignedUrl(key);
  }

  /**
   * Bulk deletion (`DeleteObjects`), up to `DELETE_OBJECTS_BATCH` keys per call.
   *
   * Emptying the trash of two hundred media used to delete the objects one by one, in series, within the HTTP request:
   * four hundred store round trips where the protocol offers one. S3 caps the call at 1,000 keys, hence the splitting.
   *
   * Returns the keys the storage REFUSED (the `Errors` element of the response) rather than throwing: a partial deletion
   * is a normal event here, and the caller needs the exact list to queue a retry. A transport failure, on the other hand,
   * is propagated: it is the same rule as `deleteObject`.
   */
  private async deleteObjects(keys: readonly string[]): Promise<string[]> {
    if (keys.length === 0) return [];
    const refused: string[] = [];
    for (let i = 0; i < keys.length; i += DELETE_OBJECTS_BATCH) {
      const batch = keys.slice(i, i + DELETE_OBJECTS_BATCH);
      const res = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })) },
        }),
      );
      for (const err of res.Errors ?? []) if (err.Key) refused.push(err.Key);
    }
    // A single sweep of the cache for the whole batch: `forgetPresignedUrl` per key would cost here a
    // thousand traversals of a five-thousand-entry table.
    this.forgetPresignedKeys(new Set(keys));
    return refused;
  }

  /** Grouped forgetting: a single traversal of the cache for a batch of deleted keys. */
  private forgetPresignedKeys(keys: Set<string>): void {
    if (keys.size === 0) return;
    for (const [cacheKey, entry] of this.presignCache) {
      if (keys.has(entry.objectKey)) this.presignCache.delete(cacheKey);
    }
  }

  /** Iterates all objects of the bucket (key, size, last write): storage map (admin), delayed purge. */
  async *iterateObjects(prefix?: string): AsyncGenerator<BlobListing> {
    let continuationToken: string | undefined;
    do {
      const list = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const o of list.Contents ?? [])
        yield { key: o.Key!, size: o.Size ?? 0, lastModified: o.LastModified };
      continuationToken = list.IsTruncated ? list.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  /** Deletes all objects under a prefix (e.g. a whole MediaObject or a Version). */
  private async deletePrefix(prefix: string): Promise<void> {
    let continuationToken: string | undefined;
    do {
      const list = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      const objects = (list.Contents ?? []).map((o) => ({ Key: o.Key! }));
      if (objects.length > 0) {
        await this.client.send(
          new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: objects } }),
        );
      }
      continuationToken = list.IsTruncated ? list.NextContinuationToken : undefined;
    } while (continuationToken);
    this.forgetPresignedPrefix(prefix);
  }
}
