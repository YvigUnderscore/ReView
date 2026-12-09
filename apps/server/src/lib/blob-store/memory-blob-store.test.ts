// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryBlobStore } from './memory-blob-store.js';

/** The in-memory fake behaves like a store, so tests that use it check outcomes, not calls. */
let store: MemoryBlobStore;
let dir: string;

beforeEach(async () => {
  store = new MemoryBlobStore(() => WRITTEN_AT);
  dir = await mkdtemp(join(tmpdir(), 'blob-store-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const WRITTEN_AT = new Date('2026-12-09T03:00:00Z');

describe('MemoryBlobStore', () => {
  it('stores bytes and reads them back in every form', async () => {
    await store.putObject('a/b.png', Buffer.from('hello world'), 'image/png');
    expect((await store.getObjectBuffer('a/b.png')).toString()).toBe('hello world');
    expect((await store.getObjectHeader('a/b.png', 5)).toString()).toBe('hello');
    expect(await store.statObject('a/b.png')).toEqual({
      size: 11,
      contentType: 'image/png',
      lastModified: WRITTEN_AT,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of await store.getObjectStream('a/b.png')) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('hello world');
  });

  it('accepts streams and files, and writes files back', async () => {
    await store.putObject('s', Readable.from([Buffer.from('ab'), Buffer.from('cd')]), 'text/plain');
    expect((await store.getObjectBuffer('s')).toString()).toBe('abcd');
    const src = join(dir, 'src.bin');
    await writeFile(src, 'from disk');
    await store.uploadFile('f', src, 'application/octet-stream');
    const dest = join(dir, 'dest.bin');
    await store.downloadToFile('f', dest);
    expect(await readFile(dest, 'utf8')).toBe('from disk');
  });

  it('applies the same content-type allowlist as the S3 adapter', async () => {
    await store.putObject('x.html', Buffer.from('<p>'), 'text/html');
    expect((await store.statObject('x.html')).contentType).toBe('application/octet-stream');
    await store.setObjectContentType('x.html', 'image/png');
    expect((await store.statObject('x.html')).contentType).toBe('image/png');
  });

  it('rejects (never throws synchronously) on a missing key', async () => {
    const read = store.getObjectBuffer('nope');
    await expect(read).rejects.toThrow('NoSuchKey');
    await expect(store.statObject('nope')).rejects.toThrow('NoSuchKey');
    await expect(store.copyObject('nope', 'dest')).rejects.toThrow('NoSuchKey');
  });

  it('assembles a multipart upload in part order and lists received parts', async () => {
    const id = await store.createMultipartUpload('big.mov', 'video/quicktime');
    store.uploadPart(id, 2, Buffer.from('world'));
    store.uploadPart(id, 1, Buffer.from('hello '));
    const parts = await store.listUploadedParts('big.mov', id);
    expect(parts.map((p) => p.partNumber)).toEqual([1, 2]);
    await store.completeMultipartUpload('big.mov', id, parts.slice().reverse());
    expect((await store.getObjectBuffer('big.mov')).toString()).toBe('hello world');
    await expect(store.listUploadedParts('big.mov', id)).rejects.toThrow('NoSuchUpload');
  });

  it('copies, lists by prefix and signs readable fake URLs', async () => {
    await store.putObject('p/1.mp4', Buffer.from('1'), 'video/mp4');
    await store.copyObject('p/1.mp4', 'p/2.mp4');
    await store.putObject('q/3', Buffer.from('333'), 'text/plain');
    const listed = [];
    for await (const o of store.iterateObjects('p/')) listed.push(o);
    expect(listed).toEqual([
      { key: 'p/1.mp4', size: 1, lastModified: WRITTEN_AT },
      { key: 'p/2.mp4', size: 1, lastModified: WRITTEN_AT },
    ]);
    expect(await store.getPresignedGetUrl('p/1.mp4')).toBe('memory://get/p/1.mp4?type=video%2Fmp4');
    expect(await store.getPresignedPutUrl('p/9.png')).toBe('memory://put/p/9.png');
  });

  it('removes one key, a batch (reporting refused keys) or a prefix', async () => {
    for (const key of ['a', 'b', 'c', 'd/1', 'd/2', 'e'])
      await store.putObject(key, Buffer.from(key), 'text/plain');
    expect(await store.remove({ key: 'a' })).toEqual([]);
    store.refuseKeys.add('c');
    expect(await store.remove({ keys: ['b', 'c'] })).toEqual(['c']);
    expect(await store.remove({ prefix: 'd/' })).toEqual([]);
    expect([...store.objects.keys()].sort()).toEqual(['c', 'e']);
  });
});
