// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where a media's original lives. Pure functions over the media's `metadata` JSON.
 *
 * Since phase 3 the transcode keeps the camera original at `storageKey` and marks the media
 * `proxyServed`: the review plays the proxy, the original stays the reference file. Videos
 * transcoded before that carry `sourceDeleted`: their original was deleted and the proxy is their
 * only master. A rebuild of such a media writes a new proxy key and records the master in
 * `masterKey`, so the master is never written over.
 */
export interface MediaOriginalMeta {
  proxyKey?: unknown;
  proxyServed?: unknown;
  sourceDeleted?: unknown;
  masterKey?: unknown;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** The proxy that stands in for an original deleted before originals were kept, if any. */
export function legacyMasterKey(meta: MediaOriginalMeta): string | null {
  if (meta.sourceDeleted !== true) return null;
  return str(meta.masterKey) ?? str(meta.proxyKey);
}

/** Whether the review plays the proxy rather than the stored original. */
export function playsProxy(meta: MediaOriginalMeta): boolean {
  return (meta.proxyServed === true || meta.sourceDeleted === true) && str(meta.proxyKey) !== null;
}
