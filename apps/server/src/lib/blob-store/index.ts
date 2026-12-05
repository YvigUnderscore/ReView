// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { env } from '../../config/env.js';
import type { BlobStore } from './port.js';
import { S3BlobStore } from './s3-blob-store.js';

/**
 * The process-wide object store. Server and workers import this, typed by the port; tests mock
 * this module or hand a `MemoryBlobStore` to the code under test.
 */
export const blobStore: BlobStore = new S3BlobStore({
  bucket: env.S3_BUCKET,
  region: env.S3_REGION,
  endpoint: env.S3_ENDPOINT,
  publicEndpoint: env.S3_PUBLIC_ENDPOINT,
  forcePathStyle: env.S3_FORCE_PATH_STYLE,
  accessKeyId: env.S3_ACCESS_KEY,
  secretAccessKey: env.S3_SECRET_KEY,
  corsOrigin: env.CORS_ORIGIN,
});
