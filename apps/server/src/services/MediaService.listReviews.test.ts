// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.js', () => ({
  prisma: { mediaFile: { findMany: vi.fn(), count: vi.fn() } },
}));
vi.mock('../lib/storage.js', () => ({
  storage: { getPresignedGetUrl: vi.fn(async (k: string) => `https://minio/${k}`) },
  StorageService: { mediaKey: vi.fn(), thumbnailKey: vi.fn() },
}));
vi.mock('../lib/queues.js', () => ({ enqueueMediaJob: vi.fn() }));
vi.mock('./SocketService.js', () => ({ emitToProject: vi.fn() }));
vi.mock('./AuditService.js', () => ({ logAudit: vi.fn() }));
vi.mock('../lib/settings.js', () => ({ getNumericSetting: vi.fn(), SETTING_KEYS: {} }));
vi.mock('../lib/trash.js', () => ({ softDeleteMedia: vi.fn(), restoreMedia: vi.fn(), purgeMedia: vi.fn() }));
vi.mock('../middleware/rbac.js', () => ({ checkProjectAccess: vi.fn() }));

import { listReviews } from './MediaService.js';
import { prisma } from '../lib/prisma.js';
import { Role, type Prisma } from '../generated/prisma/client.js';
import { versionOwnAssetIs, versionTaskIs } from '../lib/versionParent.js';
import { withStack } from '../lib/versionParentFixture.js';

const findMany = vi.mocked(prisma.mediaFile.findMany);
const count = vi.mocked(prisma.mediaFile.count);
const page = { page: 1, pageSize: 100, order: 'desc' as const };
const artist = { id: 3, role: Role.ARTIST };

function lastWhere(): Prisma.MediaFileWhereInput {
  return findMany.mock.calls[0]![0]!.where!;
}

describe('MediaService.listReviews: global Reviews page (12.C)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findMany.mockResolvedValue([] as never);
    count.mockResolvedValue(0);
  });

  it('by default: published media of my projects + my drafts (membership for an ARTIST)', async () => {
    await listReviews(artist, {}, page);
    const where = lastWhere();
    expect(where.AND).toEqual([{ OR: [{ published: true }, { published: false, uploaderId: 3 }] }]);
    // A shot's task, an asset's task, the asset itself: each read through the version's media.
    const version = where.version as { OR: unknown[] };
    const project = { deletedAt: null, memberships: { some: { userId: 3 } } };
    expect(version.OR[0]).toEqual(versionTaskIs({ shot: { is: { deletedAt: null, project } } }));
  });

  it('status=draft: only my drafts; ADMIN without membership filter', async () => {
    await listReviews({ id: 1, role: Role.ADMIN }, { status: 'draft', projectId: 7 }, page);
    const where = lastWhere();
    expect(where.AND).toEqual([{ published: false, uploaderId: 1 }]);
    const version = where.version as { OR: unknown[] };
    expect(version.OR[2]).toEqual(
      versionOwnAssetIs({ deletedAt: null, project: { deletedAt: null, id: 7 } }),
    );
  });

  it('assigned=me: only the versions whose review is entrusted to me (Phase 49)', async () => {
    await listReviews(artist, { assigned: 'me' }, page);
    const version = lastWhere().version as { reviewers?: unknown };
    expect(version.reviewers).toEqual({ some: { reviewerId: 3 } });
  });

  it('without assigned: no reviewer restriction', async () => {
    await listReviews(artist, {}, page);
    expect((lastWhere().version as { reviewers?: unknown }).reviewers).toBeUndefined();
  });

  it('maps the items: presigned thumbnail, location, project', async () => {
    findMany.mockResolvedValue([
      {
        id: 5,
        kind: 'VIDEO',
        originalName: 'plan.mp4',
        published: true,
        createdAt: new Date('2026-07-12T10:00:00Z'),
        thumbnailKey: 'thumbs/5.jpg',
        uploader: { id: 2, name: 'Ana' },
        version: {
          name: 'V02',
          ...withStack({
            task: {
              name: 'Comp',
              shot: { code: 'SH010', sequence: { code: 'SQ01' }, project: { id: 7, name: 'Film' } },
              asset: null,
            },
            asset: null,
          }),
        },
      },
    ] as never);
    count.mockResolvedValue(1);
    const { items, total } = await listReviews(artist, {}, page);
    expect(total).toBe(1);
    expect(items[0]).toEqual({
      id: 5,
      kind: 'VIDEO',
      name: 'plan.mp4',
      published: true,
      createdAt: new Date('2026-07-12T10:00:00Z'),
      thumbnailUrl: 'https://minio/thumbs/5.jpg',
      hoverSprite: null,
      location: 'SQ01 · SH010 › Comp',
      versionName: 'V02',
      reviewStatus: null,
      project: { id: 7, name: 'Film' },
      uploader: 'Ana',
    });
  });

  it('exposes the hover sprite for a video that has one (42.A — #78)', async () => {
    findMany.mockResolvedValue([
      {
        id: 6,
        kind: 'VIDEO',
        originalName: 'plan2.mp4',
        published: true,
        createdAt: new Date('2026-07-12T11:00:00Z'),
        thumbnailKey: 'thumbs/6.jpg',
        metadata: { timelineSprite: { key: 'sprites/6.jpg', count: 20, cols: 5, rows: 4 } },
        uploader: null,
        version: {
          name: 'V01',
          ...withStack({ task: null, asset: { name: 'Hero', project: { id: 7, name: 'Film' } } }),
        },
      },
    ] as never);
    count.mockResolvedValue(1);
    const { items } = await listReviews(artist, {}, page);
    expect((items[0] as { hoverSprite: unknown }).hoverSprite).toEqual({
      url: 'https://minio/sprites/6.jpg',
      count: 20,
      cols: 5,
      rows: 4,
    });
  });

  it('no hover sprite for an image even with metadata (42.A — #78)', async () => {
    findMany.mockResolvedValue([
      {
        id: 7,
        kind: 'IMAGE',
        originalName: 'ref.png',
        published: true,
        createdAt: new Date('2026-07-12T12:00:00Z'),
        thumbnailKey: null,
        metadata: { timelineSprite: { key: 'sprites/7.jpg', count: 10, cols: 5, rows: 2 } },
        uploader: null,
        version: {
          name: 'V01',
          ...withStack({ task: null, asset: { name: 'Hero', project: { id: 7, name: 'Film' } } }),
        },
      },
    ] as never);
    count.mockResolvedValue(1);
    const { items } = await listReviews(artist, {}, page);
    expect((items[0] as { hoverSprite: unknown }).hoverSprite).toBeNull();
  });
});
