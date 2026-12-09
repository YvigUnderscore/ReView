// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest';
import { DelayedDeletionBlobStore, MemoryDeletionLedger, purgeDueDeletions } from './delayed-deletion.js';
import { MemoryBlobStore } from './memory-blob-store.js';

const HOUR_MS = 3_600_000;
const T0 = new Date('2026-12-09T02:00:00Z');
const at = (hours: number): Date => new Date(T0.getTime() + hours * HOUR_MS);

/** A store, its delayed front and a clock the test moves. */
function setup() {
  let now = T0;
  const clock = () => now;
  const physical = new MemoryBlobStore(clock);
  const ledger = new MemoryDeletionLedger(clock);
  const store = new DelayedDeletionBlobStore(physical, ledger);
  const purge = (hours: number, graceHours = 48) =>
    purgeDueDeletions(physical, ledger, { now: at(hours), graceHours });
  return {
    physical,
    ledger,
    store,
    purge,
    moveTo: (hours: number) => {
      now = at(hours);
    },
  };
}

const put = (store: MemoryBlobStore, key: string) => store.putObject(key, Buffer.from(key), 'video/mp4');

describe('DelayedDeletionBlobStore: remove records, never deletes', () => {
  it('records a key, a batch and a prefix, and leaves every object in place', async () => {
    const { physical, ledger, store } = setup();
    for (const k of ['a', 'b', 'c', 'd/1', 'd/2']) await put(physical, k);
    expect(await store.remove({ key: 'a' })).toEqual([]);
    expect(await store.remove({ keys: ['b', 'c'] })).toEqual([]);
    expect(await store.remove({ prefix: 'd/' })).toEqual([]);
    expect(physical.objects.size).toBe(5);
    expect(ledger.rows.map((r) => [r.key, r.isPrefix])).toEqual([
      ['a', false],
      ['b', false],
      ['c', false],
      ['d/', true],
    ]);
  });

  it('records nothing for an empty batch, and refuses an empty prefix (the whole bucket)', async () => {
    const { ledger, store } = setup();
    await store.remove({ keys: [] });
    await expect(store.remove({ prefix: '' })).rejects.toThrow(/whole bucket/);
    expect(ledger.rows).toEqual([]);
  });

  it('forwards everything else to the store it wraps', async () => {
    const { physical, store } = setup();
    await store.putObject('x.png', Buffer.from('x'), 'image/png');
    expect((await physical.getObjectBuffer('x.png')).toString()).toBe('x');
    expect(await store.getPresignedGetUrl('x.png')).toBe('memory://get/x.png?type=image%2Fpng');
  });
});

describe('purgeDueDeletions', () => {
  it('deletes nothing before the grace delay, everything due after it', async () => {
    const { physical, ledger, store, purge } = setup();
    await put(physical, 'a');
    await put(physical, 'd/1');
    await store.remove({ key: 'a' });
    await store.remove({ prefix: 'd/' });

    expect(await purge(47)).toEqual({ deleted: 0, failed: 0 });
    expect(physical.objects.size).toBe(2);

    expect(await purge(48)).toEqual({ deleted: 2, failed: 0 });
    expect(physical.objects.size).toBe(0);
    expect(ledger.rows).toEqual([]);
  });

  it('keeps a key written again after the request: it is live data', async () => {
    const { physical, ledger, store, purge, moveTo } = setup();
    await put(physical, 'avatar.png');
    await store.remove({ key: 'avatar.png' });
    moveTo(1);
    await put(physical, 'avatar.png');
    expect(await purge(49)).toEqual({ deleted: 1, failed: 0 });
    expect(physical.objects.has('avatar.png')).toBe(true);
    expect(ledger.rows).toEqual([]);
  });

  it('keeps the objects added under a prefix after the request', async () => {
    const { physical, store, purge, moveTo } = setup();
    await put(physical, 'm/old');
    await store.remove({ prefix: 'm/' });
    moveTo(2);
    await put(physical, 'm/new');
    await purge(50);
    expect([...physical.objects.keys()]).toEqual(['m/new']);
  });

  it('settles a deletion whose object is already gone', async () => {
    const { ledger, store, purge } = setup();
    await store.remove({ key: 'never-there' });
    expect(await purge(48)).toEqual({ deleted: 1, failed: 0 });
    expect(ledger.rows).toEqual([]);
  });

  it('keeps a row the store refused, for the next pass, without blocking the others', async () => {
    const { physical, ledger, store } = setup();
    await put(physical, 'p/stuck');
    await put(physical, 'q');
    physical.refuseKeys.add('p/stuck');
    await store.remove({ prefix: 'p/' });
    await store.remove({ key: 'q' });
    const errors: string[] = [];
    const result = await purgeDueDeletions(physical, ledger, {
      now: at(48),
      graceHours: 48,
      onError: (_err, row) => errors.push(row.key),
    });
    expect(result).toEqual({ deleted: 1, failed: 1 });
    expect(errors).toEqual(['p/']);
    expect(ledger.rows.map((r) => r.key)).toEqual(['p/']);
    expect(physical.objects.has('q')).toBe(false);
  });
});

/**
 * The control test of the backup probe (`probes/garage-backup`, DESIGN check 6), on the port: a
 * backup lists the bucket, then copies object by object for hours; the trash is purged in between.
 */
describe('a trash purge during a backup run', () => {
  async function backupWithPurgeInBetween(graceHours: number) {
    const { physical, store, purge } = setup();
    await put(physical, 'projects/p/v1/1/plate.mov');
    // 02:00: the backup dumps the database (which still references the file) and lists the bucket.
    const listed: string[] = [];
    for await (const o of physical.iterateObjects()) listed.push(o.key);
    // 03:00: the trash empties; the maintenance purge runs right after.
    await store.remove({ key: 'projects/p/v1/1/plate.mov' });
    await purge(1, graceHours);
    // 05:00: the backup reaches the object it listed.
    const copied: string[] = [];
    for (const key of listed) {
      const bytes = await physical.getObjectBuffer(key).catch(() => null);
      if (bytes) copied.push(key);
    }
    return { listed, copied };
  }

  it('loses nothing with the grace delay', async () => {
    const { listed, copied } = await backupWithPurgeInBetween(48);
    expect(copied).toEqual(listed);
  });

  it('control: without a delay the backup loses the object it listed', async () => {
    const { listed, copied } = await backupWithPurgeInBetween(0);
    expect(listed).toHaveLength(1);
    expect(copied).toEqual([]);
  });
});
