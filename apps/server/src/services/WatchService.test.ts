// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    watch: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
    mediaFile: { findUnique: vi.fn() },
    version: { findUnique: vi.fn() },
  },
}));
vi.mock('./NotificationService.js', () => ({ notify: vi.fn() }));

import { setWatch, notifyWatchers } from './WatchService.js';
import { prisma } from '../lib/prisma.js';
import { notify } from './NotificationService.js';
import { withStack } from '../lib/versionParentFixture.js';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('setWatch (32.G)', () => {
  it('active : upsert idempotent', async () => {
    await setWatch(1, 'SHOT', 7, true);
    expect(prisma.watch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { userId: 1, targetType: 'SHOT', targetId: 7 },
      }),
    );
  });
  it('deactivates: deleteMany', async () => {
    await setWatch(1, 'SHOT', 7, false);
    expect(prisma.watch.deleteMany).toHaveBeenCalledWith({
      where: { userId: 1, targetType: 'SHOT', targetId: 7 },
    });
  });
});

describe('notifyWatchers (32.G)', () => {
  it('notifies the followers of the media chain, exclusions deducted', async () => {
    vi.mocked(prisma.mediaFile.findUnique).mockResolvedValue({
      versionId: 42,
      version: withStack({ task: { shotId: 7, assetId: null }, asset: null }),
    } as never);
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
    expect(prisma.watch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { targetType: 'VERSION', targetId: 42 },
            { targetType: 'SHOT', targetId: 7 },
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
    vi.mocked(prisma.version.findUnique).mockResolvedValue({
      assetId: 12,
      task: null,
    } as never);
    vi.mocked(prisma.watch.findMany).mockResolvedValue([{ userId: 6 }] as never);
    await notifyWatchers({
      versionId: 42,
      projectId: 2,
      messageKey: 'notification.decision',
      referenceId: 77,
    });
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
    expect(notify).not.toHaveBeenCalled();
  });
});
