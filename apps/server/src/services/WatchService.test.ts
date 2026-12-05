// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    watch: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
    mediaFile: { findUnique: vi.fn() },
  },
}));
vi.mock('./NotificationService.js', () => ({ notify: vi.fn() }));
// The folder lookups are SQL (covered by preference-targets.itest.ts).
vi.mock('../lib/preferenceTargets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/preferenceTargets.js')>()),
  folderTargetOf: vi.fn(),
  folderIdsAboveVersion: vi.fn(),
  entitiesOfFolders: vi.fn(),
}));

import { setWatch, notifyWatchers, listForUser } from './WatchService.js';
import { prisma } from '../lib/prisma.js';
import { notify } from './NotificationService.js';
import { entitiesOfFolders, folderIdsAboveVersion, folderTargetOf } from '../lib/preferenceTargets.js';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(folderTargetOf).mockResolvedValue({ targetType: 'core.folder', targetId: 70 });
  vi.mocked(folderIdsAboveVersion).mockResolvedValue([1, 7, 70]);
});

describe('setWatch (32.G)', () => {
  it('stores a shot watch on its folder, idempotently', async () => {
    await setWatch(1, 'SHOT', 7, true);
    expect(folderTargetOf).toHaveBeenCalledWith('SHOT', 7);
    expect(prisma.watch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { userId: 1, targetType: 'core.folder', targetId: 70 },
      }),
    );
  });

  it('stores a version watch as core.version, without a folder lookup', async () => {
    await setWatch(1, 'VERSION', 42, true);
    expect(folderTargetOf).not.toHaveBeenCalled();
    expect(prisma.watch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { userId: 1, targetType: 'core.version', targetId: 42 } }),
    );
  });

  it('deactivates: deleteMany on the stored target', async () => {
    await setWatch(1, 'SHOT', 7, false);
    expect(prisma.watch.deleteMany).toHaveBeenCalledWith({
      where: { userId: 1, targetType: 'core.folder', targetId: 70 },
    });
  });

  it('a shot without a folder is not watched', async () => {
    vi.mocked(folderTargetOf).mockResolvedValue(null);
    expect(await setWatch(1, 'SHOT', 7, true)).toBe(false);
    expect(prisma.watch.upsert).not.toHaveBeenCalled();
  });
});

describe('listForUser', () => {
  it('answers with the V2 types, dropping folders that are no longer a shot or an asset', async () => {
    vi.mocked(prisma.watch.findMany).mockResolvedValue([
      { targetType: 'core.folder', targetId: 70 },
      { targetType: 'core.version', targetId: 42 },
      { targetType: 'core.folder', targetId: 99 },
    ] as never);
    vi.mocked(entitiesOfFolders).mockResolvedValue(new Map([[70, { type: 'SHOT', id: 7 }]]));
    expect(await listForUser(1)).toEqual([
      { targetType: 'SHOT', targetId: 7 },
      { targetType: 'VERSION', targetId: 42 },
    ]);
  });
});

describe('notifyWatchers (32.G)', () => {
  it('notifies the followers of the version and of every folder above it, exclusions deducted', async () => {
    vi.mocked(prisma.mediaFile.findUnique).mockResolvedValue({ versionId: 42 } as never);
    vi.mocked(prisma.watch.findMany).mockResolvedValue([
      { userId: 3 },
      { userId: 4 },
      { userId: 5 },
      { userId: 3 },
    ] as never);
    const out = await notifyWatchers({
      mediaObjectId: 9,
      projectId: 2,
      messageKey: 'notification.watchedComment',
      exclude: [5],
    });
    expect(out.sort()).toEqual([3, 4]);
    expect(folderIdsAboveVersion).toHaveBeenCalledWith(42);
    expect(prisma.watch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { targetType: 'core.version', targetId: 42 },
            { targetType: 'core.folder', targetId: { in: [1, 7, 70] } },
          ],
        },
      }),
    );
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 3, kind: 'watch', referenceId: 9 }),
    );
  });

  it('chain per version (decision): explicit referenceId kept', async () => {
    vi.mocked(prisma.watch.findMany).mockResolvedValue([{ userId: 6 }] as never);
    await notifyWatchers({
      versionId: 42,
      projectId: 2,
      messageKey: 'notification.decision',
      referenceId: 77,
    });
    expect(prisma.mediaFile.findUnique).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 6, referenceId: 77 }));
  });

  it('unknown media: nobody to notify', async () => {
    vi.mocked(prisma.mediaFile.findUnique).mockResolvedValue(null);
    const out = await notifyWatchers({
      mediaObjectId: 999,
      projectId: 2,
      messageKey: 'notification.watchedComment',
    });
    expect(out).toEqual([]);
    expect(prisma.watch.findMany).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
