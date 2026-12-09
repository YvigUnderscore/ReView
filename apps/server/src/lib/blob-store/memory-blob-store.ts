// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Readable } from 'node:stream';
import { readFile, writeFile } from 'node:fs/promises';
import { safeUploadContentType } from '../uploadContentType.js';
import type { BlobListing, BlobRemoval, BlobStat, BlobStore, UploadedPart } from './port.js';
import { responseTypeFromKey } from './read-policy.js';

interface StoredBlob {
  body: Buffer;
  contentType: string;
  modifiedAt: Date;
}

/**
 * In-memory `BlobStore` for tests: real behaviour (bytes, listing, deletion, multipart) without a
 * store or SDK mocks. Presigned URLs are readable fakes (`memory://<op>/<key>`) so a test can
 * assert which key was signed.
 */
export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, StoredBlob>();
  /** Keys a `{ keys }` removal refuses, to exercise the partial-failure path. */
  readonly refuseKeys = new Set<string>();
  private uploads = new Map<string, { key: string; contentType: string; parts: Map<number, Buffer> }>();
  private nextUploadId = 1;

  /** @param now Clock stamped on every write; a test moves it to exercise the delayed purge. */
  constructor(private readonly now: () => Date = () => new Date()) {}

  ping(): Promise<boolean> {
    return Promise.resolve(true);
  }

  ensureBucket(): Promise<void> {
    return Promise.resolve();
  }

  getPresignedPutUrl(key: string): Promise<string> {
    return Promise.resolve(`memory://put/${key}`);
  }

  createMultipartUpload(key: string, contentType: string): Promise<string> {
    const id = `upload-${String(this.nextUploadId++)}`;
    this.uploads.set(id, { key, contentType: safeUploadContentType(contentType), parts: new Map() });
    return Promise.resolve(id);
  }

  getPresignedPartUrls(
    key: string,
    uploadId: string,
    partNumbers: number[],
  ): Promise<{ partNumber: number; url: string }[]> {
    return Promise.resolve(
      partNumbers.map((partNumber) => ({
        partNumber,
        url: `memory://part/${key}?uploadId=${uploadId}&partNumber=${String(partNumber)}`,
      })),
    );
  }

  /** Test helper: what the browser does with a part URL. */
  uploadPart(uploadId: string, partNumber: number, body: Buffer): void {
    this.upload(uploadId).parts.set(partNumber, body);
  }

  listUploadedParts(_key: string, uploadId: string): Promise<UploadedPart[]> {
    return this.later(() =>
      [...this.upload(uploadId).parts.keys()]
        .sort((a, b) => a - b)
        .map((partNumber) => ({ partNumber, etag: `"${String(partNumber)}"` })),
    );
  }

  completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]): Promise<void> {
    return this.later(() => {
      const upload = this.upload(uploadId);
      const ordered = parts.slice().sort((a, b) => a.partNumber - b.partNumber);
      const body = Buffer.concat(ordered.map((p) => upload.parts.get(p.partNumber) ?? Buffer.alloc(0)));
      this.objects.set(key, { body, contentType: upload.contentType, modifiedAt: this.now() });
      this.uploads.delete(uploadId);
    });
  }

  abortMultipartUpload(_key: string, uploadId: string): Promise<void> {
    this.uploads.delete(uploadId);
    return Promise.resolve();
  }

  copyObject(srcKey: string, destKey: string): Promise<void> {
    return this.later(() => {
      const src = this.get(srcKey);
      this.objects.set(destKey, {
        body: Buffer.from(src.body),
        contentType: src.contentType,
        modifiedAt: this.now(),
      });
    });
  }

  setObjectContentType(key: string, contentType: string): Promise<void> {
    return this.later(() => {
      const blob = this.get(key);
      blob.contentType = safeUploadContentType(contentType);
      blob.modifiedAt = this.now();
    });
  }

  getPresignedGetUrl(key: string, _ttlSeconds?: number, contentTypeOverride?: string): Promise<string> {
    const type = safeUploadContentType(contentTypeOverride ?? responseTypeFromKey(key));
    return Promise.resolve(`memory://get/${key}?type=${encodeURIComponent(type)}`);
  }

  forgetPresignedUrl(): void {
    // Nothing memoized.
  }

  async putObject(key: string, body: Buffer | Readable, contentType: string): Promise<void> {
    const bytes = Buffer.isBuffer(body) ? body : await collect(body);
    this.objects.set(key, {
      body: bytes,
      contentType: safeUploadContentType(contentType),
      modifiedAt: this.now(),
    });
  }

  async uploadFile(key: string, srcPath: string, contentType: string): Promise<void> {
    await this.putObject(key, await readFile(srcPath), contentType);
  }

  getObjectStream(key: string): Promise<Readable> {
    return this.later(() => Readable.from([this.get(key).body]));
  }

  getObjectBuffer(key: string): Promise<Buffer> {
    return this.later(() => Buffer.from(this.get(key).body));
  }

  getObjectHeader(key: string, length = 32): Promise<Buffer> {
    return this.later(() => Buffer.from(this.get(key).body.subarray(0, length)));
  }

  async downloadToFile(key: string, destPath: string): Promise<void> {
    await writeFile(destPath, await this.getObjectBuffer(key));
  }

  statObject(key: string): Promise<BlobStat> {
    return this.later(() => {
      const blob = this.get(key);
      return { size: blob.body.length, contentType: blob.contentType, lastModified: blob.modifiedAt };
    });
  }

  async *iterateObjects(prefix = ''): AsyncGenerator<BlobListing> {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    for (const key of keys) {
      const blob = this.objects.get(key);
      if (blob) yield { key, size: blob.body.length, lastModified: blob.modifiedAt };
      await Promise.resolve();
    }
  }

  remove(target: BlobRemoval): Promise<string[]> {
    if ('key' in target) {
      this.objects.delete(target.key);
      return Promise.resolve([]);
    }
    if ('keys' in target) {
      const refused = target.keys.filter((k) => this.refuseKeys.has(k));
      for (const k of target.keys) if (!this.refuseKeys.has(k)) this.objects.delete(k);
      return Promise.resolve(refused);
    }
    for (const k of [...this.objects.keys()]) if (k.startsWith(target.prefix)) this.objects.delete(k);
    return Promise.resolve([]);
  }

  /** Runs `fn` as the store would answer: a throw becomes a rejection, never a synchronous error. */
  private later<T>(fn: () => T): Promise<T> {
    return Promise.resolve().then(fn);
  }

  private get(key: string): StoredBlob {
    const blob = this.objects.get(key);
    // Same failure as a missing object in S3: callers already handle a rejected read.
    if (!blob) throw Object.assign(new Error(`NoSuchKey: ${key}`), { name: 'NoSuchKey' });
    return blob;
  }

  private upload(uploadId: string): { key: string; contentType: string; parts: Map<number, Buffer> } {
    const upload = this.uploads.get(uploadId);
    if (!upload) throw Object.assign(new Error(`NoSuchUpload: ${uploadId}`), { name: 'NoSuchUpload' });
    return upload;
  }
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
}
