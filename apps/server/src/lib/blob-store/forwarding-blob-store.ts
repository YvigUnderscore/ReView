// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Readable } from 'node:stream';
import type { BlobListing, BlobRemoval, BlobStat, BlobStore, UploadedPart } from './port.js';

/**
 * A `BlobStore` that hands every call to another one. The storage rules (delayed deletion, the
 * "not in the backup" guard) extend it and override only the method they govern, so a method added
 * to the port is forwarded once, here.
 */
export class ForwardingBlobStore implements BlobStore {
  constructor(protected readonly inner: BlobStore) {}

  ping(): Promise<boolean> {
    return this.inner.ping();
  }

  ensureBucket(): Promise<void> {
    return this.inner.ensureBucket();
  }

  getPresignedPutUrl(key: string, contentType: string, ttlSeconds?: number): Promise<string> {
    return this.inner.getPresignedPutUrl(key, contentType, ttlSeconds);
  }

  createMultipartUpload(key: string, contentType: string): Promise<string> {
    return this.inner.createMultipartUpload(key, contentType);
  }

  getPresignedPartUrls(
    key: string,
    uploadId: string,
    partNumbers: number[],
    ttlSeconds?: number,
  ): Promise<{ partNumber: number; url: string }[]> {
    return this.inner.getPresignedPartUrls(key, uploadId, partNumbers, ttlSeconds);
  }

  listUploadedParts(key: string, uploadId: string): Promise<UploadedPart[]> {
    return this.inner.listUploadedParts(key, uploadId);
  }

  completeMultipartUpload(key: string, uploadId: string, parts: UploadedPart[]): Promise<void> {
    return this.inner.completeMultipartUpload(key, uploadId, parts);
  }

  abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    return this.inner.abortMultipartUpload(key, uploadId);
  }

  copyObject(srcKey: string, destKey: string): Promise<void> {
    return this.inner.copyObject(srcKey, destKey);
  }

  setObjectContentType(key: string, contentType: string): Promise<void> {
    return this.inner.setObjectContentType(key, contentType);
  }

  getPresignedGetUrl(key: string, ttlSeconds?: number, contentTypeOverride?: string): Promise<string> {
    return this.inner.getPresignedGetUrl(key, ttlSeconds, contentTypeOverride);
  }

  forgetPresignedUrl(key: string): void {
    this.inner.forgetPresignedUrl(key);
  }

  putObject(key: string, body: Buffer | Readable, contentType: string): Promise<void> {
    return this.inner.putObject(key, body, contentType);
  }

  uploadFile(key: string, srcPath: string, contentType: string): Promise<void> {
    return this.inner.uploadFile(key, srcPath, contentType);
  }

  getObjectStream(key: string): Promise<Readable> {
    return this.inner.getObjectStream(key);
  }

  getObjectBuffer(key: string): Promise<Buffer> {
    return this.inner.getObjectBuffer(key);
  }

  getObjectHeader(key: string, length?: number): Promise<Buffer> {
    return this.inner.getObjectHeader(key, length);
  }

  downloadToFile(key: string, destPath: string): Promise<void> {
    return this.inner.downloadToFile(key, destPath);
  }

  statObject(key: string): Promise<BlobStat> {
    return this.inner.statObject(key);
  }

  iterateObjects(prefix?: string): AsyncGenerator<BlobListing> {
    return this.inner.iterateObjects(prefix);
  }

  remove(target: BlobRemoval): Promise<string[]> {
    return this.inner.remove(target);
  }
}
