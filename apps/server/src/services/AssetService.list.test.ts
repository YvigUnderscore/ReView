// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { db, thumbs } = vi.hoisted(() => ({
  db: {
    asset: { findMany: vi.fn(), count: vi.fn(), findUnique: vi.fn() },
    // An asset's own versions are read through the tree (phase 2b): list here, counts in `$queryRaw`.
    version: { findMany: vi.fn() },
    // "Awaiting review" dot: a single grouped SQL aggregate for the whole page.
    $queryRaw: vi.fn(),
  },
  thumbs: {
    firstMediaThumbKeysForAssets: vi.fn(),
    firstMediaThumbKeyForAsset: vi.fn(),
    effectiveThumbnailUrl: vi.fn(),
  },
}));

vi.mock('../lib/prisma.js', () => ({ prisma: db }));
vi.mock('./shotgrid/ShotgridPushService.js', () => ({ enqueuePush: vi.fn() }));
vi.mock('../lib/thumbnails.js', () => thumbs);

import { list, getDetail } from './AssetService.js';
import { decodeCursor, encodeCursor } from '../lib/pagination.js';

const page = { page: 1, pageSize: 100, order: 'desc' as const };

beforeEach(() => {
  vi.clearAllMocks();
  db.$queryRaw.mockResolvedValue([]);
  db.version.findMany.mockResolvedValue([]);
  db.asset.findMany.mockResolvedValue([
    // `include.assignees`: Prisma always returns the requested relation.
    { id: 4, name: 'Ship', thumbnailKey: null, assignees: [] },
  ]);
  db.asset.count.mockResolvedValue(1);
  thumbs.firstMediaThumbKeysForAssets.mockResolvedValue(new Map());
  thumbs.firstMediaThumbKeyForAsset.mockResolvedValue(null);
  thumbs.effectiveThumbnailUrl.mockResolvedValue(null);
});

describe('AssetService.list', () => {
  it('sorts by name then id, the same rule used everywhere else', async () => {
    await list(3, page);
    expect(db.asset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
    );
  });

  it("keeps the steps and tasks that the cards' context menu consumes", async () => {
    await list(3, page);
    const args = db.asset.findMany.mock.calls[0]![0] as { include: Record<string, unknown> };
    expect(args.include.departments).toBeDefined();
    expect(args.include.tasks).toBeDefined();
    // The version count no longer goes through V2's relation: it is added from the tree.
    expect(args.include._count).toEqual({ select: { tasks: true } });
  });

  it('resolves thumbnails in one grouped pass', async () => {
    await list(3, page);
    expect(thumbs.firstMediaThumbKeysForAssets).toHaveBeenCalledTimes(1);
    expect(thumbs.firstMediaThumbKeysForAssets).toHaveBeenCalledWith([4]);
  });

  it('resumes after the cursor on the (name, id) pair', async () => {
    await list(3, { ...page, cursor: encodeCursor('Ship', 4) });
    const args = db.asset.findMany.mock.calls[0]![0] as { skip: number; where: { AND: unknown[] } };
    expect(args.skip).toBe(0);
    expect(args.where.AND).toEqual([
      { OR: [{ name: { gt: 'Ship' } }, { AND: [{ name: 'Ship' }, { id: { gt: 4 } }] }] },
    ]);
  });

  it('returns a next-page cursor when the page is full', async () => {
    db.asset.findMany.mockResolvedValue([
      { id: 4, name: 'Ship', thumbnailKey: null, assignees: [] },
      { id: 9, name: 'Tank', thumbnailKey: null, assignees: [] },
    ]);
    db.asset.count.mockResolvedValue(1000);
    const res = await list(3, { ...page, pageSize: 2 });
    expect(res).toMatchObject({ total: 1000, pageCount: 500, hasMore: true });
    expect(decodeCursor(res.nextCursor ?? undefined)).toEqual({ value: 'Tank', id: 9 });
  });
});

describe('AssetService.getDetail', () => {
  it('caps the version history and returns the real count', async () => {
    db.asset.findUnique.mockResolvedValue({ id: 4, projectId: 3, thumbnailKey: null, _count: { tasks: 2 } });
    db.$queryRaw.mockResolvedValue([{ assetId: 4, count: 250n }]);
    const detail = await getDetail(4);
    const include = db.asset.findUnique.mock.calls[0]![0].include as {
      tasks: { take: number; orderBy: unknown };
      _count: unknown;
    };
    // The versions come from the tree: capped list, real count.
    expect(db.version.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 200, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
    );
    expect(include.tasks).toMatchObject({ take: 200, orderBy: [{ order: 'asc' }, { id: 'asc' }] });
    expect(include._count).toEqual({ select: { tasks: true } });
    expect(detail._count).toEqual({ versions: 250, tasks: 2 });
  });

  it('reports a missing asset rather than returning an empty object', async () => {
    db.asset.findUnique.mockResolvedValue(null);
    await expect(getDetail(404)).rejects.toThrow();
  });

  it('computes the detail thumbnail as before the move out of the route', async () => {
    db.asset.findUnique.mockResolvedValue({ id: 4, projectId: 3, thumbnailKey: 'k.jpg' });
    thumbs.effectiveThumbnailUrl.mockResolvedValue('url:k.jpg');
    await expect(getDetail(4)).resolves.toMatchObject({ thumbnailUrl: 'url:k.jpg' });
    expect(thumbs.firstMediaThumbKeyForAsset).toHaveBeenCalledWith(4);
  });
});
