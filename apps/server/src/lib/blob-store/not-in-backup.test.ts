// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { MemoryBlobStore } from './memory-blob-store.js';
import {
  NOT_IN_BACKUP_CODE,
  NOT_IN_BACKUP_REFRESH_MS,
  NotInBackupGuard,
  NotInBackupIndex,
  isNotInBackupError,
  urlUnlessNotInBackup,
  type NotInBackupMedia,
} from './not-in-backup.js';

const PLATE: NotInBackupMedia = { id: 7, storageKey: 'projects/p/s/v1/7/plate.mov' };
const LEGACY: NotInBackupMedia = {
  id: 8,
  storageKey: 'projects/p/s/v1/8/a.mov',
  masterKey: 'derived/8/proxy.mp4',
};
const FRAMES: NotInBackupMedia = {
  id: 9,
  storageKey: 'projects/p/s/v1/9/seq.json',
  sequencePrefix: 'frames/9',
};

function guarded(media: NotInBackupMedia[]) {
  const source = vi.fn(() => Promise.resolve(media));
  let now = 0;
  const index = new NotInBackupIndex(source, () => now);
  return {
    source,
    index,
    store: new NotInBackupGuard(new MemoryBlobStore(), index),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('NotInBackupIndex', () => {
  it("refuses a flagged media's original, its master proxy, its frames and its rebuildable previews", async () => {
    const { index } = guarded([PLATE, LEGACY, FRAMES]);
    for (const key of [
      PLATE.storageKey,
      'derived/7/proxy.mp4',
      'derived/7/hls/master.m3u8',
      'derived/7/timeline-sprite.jpg',
      'derived/8/proxy.mp4',
      'derived/8/proxy-mkx1.mp4',
      'frames/9/0001.exr',
    ])
      expect(await index.refuses(key), key).toBe(true);
  });

  it('lets through the thumbnail, the hand-made files and every other media', async () => {
    const { index } = guarded([PLATE]);
    for (const key of [
      'derived/7/thumbnail.jpg',
      'derived/7/splat-mask.bin',
      'derived/7/reference-1.png',
      'derived/70/proxy.mp4',
      'projects/p/s/v1/70/plate.mov',
      'avatars/1.png',
    ])
      expect(await index.refuses(key), key).toBe(false);
  });

  it('reads the flagged media once per minute, and again after invalidate', async () => {
    const { source, index, advance } = guarded([]);
    await Promise.all([index.refuses('a'), index.refuses('b')]);
    expect(source).toHaveBeenCalledTimes(1);
    advance(NOT_IN_BACKUP_REFRESH_MS - 1);
    await index.refuses('c');
    expect(source).toHaveBeenCalledTimes(1);
    advance(1);
    await index.refuses('d');
    expect(source).toHaveBeenCalledTimes(2);
    index.invalidate();
    await index.refuses('e');
    expect(source).toHaveBeenCalledTimes(3);
  });
});

describe('NotInBackupGuard: the signer', () => {
  it('refuses to sign a file left out of the backup (410, MEDIA_NOT_IN_BACKUP)', async () => {
    const { store } = guarded([PLATE]);
    const refusal = await store.getPresignedGetUrl(PLATE.storageKey).catch((err: unknown) => err);
    expect(isNotInBackupError(refusal)).toBe(true);
    expect(refusal).toMatchObject({ statusCode: 410, code: NOT_IN_BACKUP_CODE });
  });

  it('signs everything else as before', async () => {
    const { store } = guarded([PLATE]);
    expect(await store.getPresignedGetUrl('derived/7/thumbnail.jpg')).toBe(
      'memory://get/derived/7/thumbnail.jpg?type=image%2Fjpeg',
    );
  });

  it('urlUnlessNotInBackup turns only that refusal into null', async () => {
    const { store } = guarded([PLATE]);
    expect(await urlUnlessNotInBackup(store.getPresignedGetUrl(PLATE.storageKey))).toBeNull();
    await expect(urlUnlessNotInBackup(Promise.reject(new Error('store down')))).rejects.toThrow('store down');
  });
});
