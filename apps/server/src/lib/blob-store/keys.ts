// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Storage key conventions. Pure functions: they name objects, they never touch the store, so any
 * `BlobStore` implementation uses the same keys.
 */
export const blobKeys = {
  /**
   * Readable media key (hierarchical slugs):
   *   projects/{projectSlug}/{parentSegment}/{versionName}/{mediaId}/{filenameSain}
   * The `mediaId` stays as a folder to guarantee uniqueness even with identical names.
   */
  mediaKey(args: {
    projectSlug: string;
    parentSegment: string;
    versionName: string;
    mediaId: number;
    filename: string;
  }): string {
    const { projectSlug, parentSegment, versionName, mediaId, filename } = args;
    return `projects/${projectSlug}/${parentSegment}/${versionName}/${mediaId}/${filename}`;
  },
  thumbnailKey(mediaId: number, ext = 'webp'): string {
    return `derived/${mediaId}/thumbnail.${ext}`;
  },
  /** Web proxy of a video, first transcode. */
  proxyKey(mediaId: number): string {
    return `derived/${mediaId}/proxy.mp4`;
  },
  /**
   * Web proxy rebuilt for a media whose proxy is its only master (a video transcoded before the
   * originals were kept): the rebuild writes here, a new key, and the master is never written over.
   */
  rebuiltProxyKey(mediaId: number, token: string): string {
    return `derived/${mediaId}/proxy-${token}.mp4`;
  },
  /**
   * Whether `key` is a preview the worker rebuilds from the original (proxies, HLS ladder, sprites,
   * converted model), as opposed to what only a person can make (thumbnail chosen by hand, splat
   * masks, reference images). A media whose original is not in the backup has lost these too.
   */
  isRebuildableDerived(key: string): boolean {
    return REBUILDABLE_DERIVED.test(key);
  },
  /** Non-destructive deletion mask of a splat (binary bitset): 10.G. */
  splatMaskKey(mediaId: number): string {
    return `derived/${mediaId}/splat-mask.bin`;
  },
  /** Subset transforms of splats (delta + index binary ops): Phase 28. */
  splatSubsetKey(mediaId: number): string {
    return `derived/${mediaId}/splat-subset.bin`;
  },
  avatarKey(userId: number, ext: string): string {
    return `avatars/${userId}${ext}`;
  },
  /**
   * Thumbnail chosen by hand for a sequence, a shot or an asset (C3). The `thumbnailKey` column and the PATCH had existed
   * for a long time, but nothing could produce the key: no entity had ever been able to carry an image.
   */
  entityThumbnailKey(holder: 'sequence' | 'shot' | 'asset', id: number, ext: string): string {
    return `entity-thumbs/${holder}/${id}${ext}`;
  },
  /**
   * Image of a department. Same key shape, same reserved prefix: it depends only on the identifier and the extension,
   * so replacing the image rewrites the same object, and the client cannot point a department elsewhere.
   */
  departmentImageKey(id: number, ext: string): string {
    return `entity-thumbs/department/${id}${ext}`;
  },
};

/** Previews the worker rebuilds from the original (see `blobKeys.isRebuildableDerived`). */
const REBUILDABLE_DERIVED =
  /^derived\/\d+\/(hls\/.+|proxy(-[\w-]+)?\.mp4|client\.mp4|proxy\.jpg|sprite\.jpg|timeline-sprite\.jpg|model\.glb)$/;
