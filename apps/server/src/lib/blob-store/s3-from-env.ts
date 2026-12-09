// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { env } from '../../config/env.js';
import { S3BlobStore } from './s3-blob-store.js';

/** The S3 adapter configured from the environment, without the storage rules (`index.ts` adds them). */
export function s3BlobStoreFromEnv(): S3BlobStore {
  return new S3BlobStore({
    bucket: env.S3_BUCKET,
    region: env.S3_REGION,
    endpoint: env.S3_ENDPOINT,
    publicEndpoint: env.S3_PUBLIC_ENDPOINT,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
    corsOrigin: env.CORS_ORIGIN,
  });
}
