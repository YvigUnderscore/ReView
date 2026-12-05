// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { OPAQUE_CONTENT_TYPE } from '../uploadContentType.js';

/**
 * Response type derived from the EXTENSION of the storage key.
 *
 * The **stored** `Content-Type` is worthless when the object arrived through a presigned PUT: the presigner
 * only signs `host` (`X-Amz-SignedHeaders=host`), so the uploader sends whatever header it wants. Only the media
 * path corrected this type at finalization (`setObjectContentType`); the other presigned uploads (sheet image,
 * entity thumbnail, department image, HDRI) served the object WITHOUT a forced type, that is, with the uploader's
 * own. The key, for its part, is composed by the server from an already validated type: it is the only safe
 * source, as `lib/uploadContentType` says.
 *
 * Hence the rule, applied here once and for all rather than surface by surface: the key's extension decides the
 * type served, and **anything not recognized is rendered opaque**. No format the browser actively renders (HTML,
 * SVG, XML, JS) is reachable through this table: that is what makes it safe by construction.
 *
 * VFX formats (EXR, GLB, PLY, SPZ, USD, DPX, binary masks, `.cube` LUT) fall to `application/octet-stream`: none is
 * rendered by the browser, all are read by `arrayBuffer()`/`text()` on the viewer side, which does not look at the
 * type. It is already their stored type today, since `safeUploadContentType` brings them back to it on write.
 */
const KEY_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
};

/** Type forced on reading a key, when no explicit type is supplied. */
export function responseTypeFromKey(key: string): string {
  const slash = key.lastIndexOf('/');
  const dot = key.lastIndexOf('.');
  // A dot in a folder name is not an extension; nor is a key without an extension.
  if (dot <= slash + 1) return OPAQUE_CONTENT_TYPE;
  return KEY_CONTENT_TYPES[key.slice(dot).toLowerCase()] ?? OPAQUE_CONTENT_TYPE;
}

/**
 * Default lifetime of a presigned read: content consumed in one block.
 *
 * A presigned URL is bound to no one: the signature covers the bucket, the key and the date, nothing that ties it
 * to the account, the share link or the state of the media. Revoking a share, unpublishing or trashing therefore
 * does NOT cut a link already handed out: only its expiry does. The lifetime is the revocation, and it used to be one hour.
 *
 * Yet the overwhelming majority of these URLs are consumed within seconds of being issued (thumbnails, images, GLB,
 * splats, masks, HDRI, LUT, sprites) and reissued on every page mount (`staleTime` of 30 s on the TanStack Query side).
 * Fifteen minutes comfortably cover the gap between issuing and use, including a download triggered long after the
 * display: S3 only evaluates expiry at the START of the request, and a transfer started in time runs to completion.
 */
export const DEFAULT_GET_TTL_SECONDS = 900;

/**
 * Lifetime of a read **streamed over time** (video, audio).
 *
 * A presigned `<video src>` keeps requesting byte ranges for the whole playback: a short URL would cut the
 * projection in the middle, exactly when nobody can restart it. This content therefore keeps the historical hour.
 * This is the part of A3-05 that this batch does not close, and it must be said: a leaked video link stays readable
 * for up to 70 minutes. Closing it requires serving video behind a route that rechecks access on every request
 * (see `lib/mediaToken`), not shortening further.
 */
export const STREAMED_GET_TTL_SECONDS = 3600;

/** Default lifetime chosen from the nature of the content (see the two constants above). */
export function defaultGetTtl(key: string): number {
  const type = responseTypeFromKey(key);
  return type.startsWith('video/') || type.startsWith('audio/')
    ? STREAMED_GET_TTL_SECONDS
    : DEFAULT_GET_TTL_SECONDS;
}
