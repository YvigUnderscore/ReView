// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.js', () => ({
  prisma: { setting: { findUnique: vi.fn(), upsert: vi.fn() } },
}));
// A real (in-memory) store: the deletion test checks that the object is gone, not which call was made.
vi.mock('../lib/blob-store/index.js', async () => {
  const { MemoryBlobStore } = await import('../lib/blob-store/memory-blob-store.js');
  return { blobStore: new MemoryBlobStore() };
});

import { listWithUrls, presignUpload, add, remove } from './HdriService.js';
import { prisma } from '../lib/prisma.js';
import { blobStore } from '../lib/blob-store/index.js';
import type { MemoryBlobStore } from '../lib/blob-store/memory-blob-store.js';

const store = blobStore as MemoryBlobStore;
const findUnique = vi.mocked(prisma.setting.findUnique);
const upsert = vi.mocked(prisma.setting.upsert);

beforeEach(() => {
  vi.clearAllMocks();
  store.objects.clear();
  upsert.mockResolvedValue({} as never);
});

describe('HdriService', () => {
  it('empty list when no setting', async () => {
    findUnique.mockResolvedValue(null);
    expect(await listWithUrls()).toEqual([]);
  });

  it('presigns an upload with a key under studio/hdris and the right type', async () => {
    const presign = vi.spyOn(store, 'getPresignedPutUrl');
    const { storageKey, uploadUrl } = await presignUpload('exr');
    expect(storageKey).toMatch(/^studio\/hdris\/.*\.exr$/);
    expect(uploadUrl).toBe(`memory://put/${storageKey}`);
    expect(presign).toHaveBeenCalledWith(storageKey, 'image/x-exr');
  });

  it('refuses an invalid format', async () => {
    // @ts-expect-error test of a format outside the enumeration
    await expect(presignUpload('png')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('adds an entry by merging the existing library', async () => {
    findUnique.mockResolvedValue({ value: '[]' } as never);
    const entry = await add('Studio neutre', 'studio/hdris/x.hdr', 'hdr');
    expect(entry).toMatchObject({ name: 'Studio neutre', format: 'hdr' });
    const written = JSON.parse((upsert.mock.calls[0]![0] as { create: { value: string } }).create.value);
    expect(written).toHaveLength(1);
    expect(written[0].storageKey).toBe('studio/hdris/x.hdr');
  });

  it('refuses a storage key outside studio/hdris', async () => {
    findUnique.mockResolvedValue({ value: '[]' } as never);
    await expect(add('x', 'autre/cle.hdr', 'hdr')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('deletes an entry and its stored object', async () => {
    await store.putObject('studio/hdris/a.hdr', Buffer.from('hdr'), 'application/octet-stream');
    await store.putObject('studio/hdris/b.hdr', Buffer.from('hdr'), 'application/octet-stream');
    const existing = [{ id: 'a', name: 'A', storageKey: 'studio/hdris/a.hdr', format: 'hdr', createdAt: '' }];
    findUnique.mockResolvedValue({ value: JSON.stringify(existing) } as never);
    await remove('a');
    expect([...store.objects.keys()]).toEqual(['studio/hdris/b.hdr']);
    const written = JSON.parse((upsert.mock.calls[0]![0] as { create: { value: string } }).create.value);
    expect(written).toHaveLength(0);
  });

  it('raises notFound for an unknown id', async () => {
    findUnique.mockResolvedValue({ value: '[]' } as never);
    await expect(remove('zzz')).rejects.toMatchObject({ statusCode: 404 });
  });
});
