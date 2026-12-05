// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, pipeline, resolveFavorites } = vi.hoisted(() => ({
  db: { favorite: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() } },
  pipeline: {
    resolveProjectIdForSequence: vi.fn(),
    resolveProjectIdForShot: vi.fn(),
    resolveProjectIdForAsset: vi.fn(),
  },
  resolveFavorites: vi.fn(),
}));

vi.mock('../lib/prisma.js', () => ({ prisma: db }));
vi.mock('../lib/pipeline.js', () => pipeline);
vi.mock('../lib/favoriteEntities.js', () => ({ resolveFavorites }));
// The folder lookups are SQL (covered by preference-targets.itest.ts).
vi.mock('../lib/preferenceTargets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/preferenceTargets.js')>()),
  folderTargetOf: vi.fn(() => Promise.resolve({ targetType: 'core.folder', targetId: 40 })),
  entitiesOfFolders: vi.fn(() => Promise.resolve(new Map([[40, { type: 'SHOT', id: 4 }]]))),
}));

import { addFavorite, listFavorites, projectIdForEntity, removeFavorite } from './FavoriteService.js';

beforeEach(() => vi.clearAllMocks());

describe('projectIdForEntity', () => {
  it('a project is its own project', async () => {
    expect(await projectIdForEntity('PROJECT', 5)).toBe(5);
  });

  it('resolves sequences, shots and assets through the pipeline', async () => {
    pipeline.resolveProjectIdForSequence.mockResolvedValue(1);
    pipeline.resolveProjectIdForShot.mockResolvedValue(2);
    pipeline.resolveProjectIdForAsset.mockResolvedValue(null);
    expect(await projectIdForEntity('SEQUENCE', 10)).toBe(1);
    expect(await projectIdForEntity('SHOT', 11)).toBe(2);
    expect(await projectIdForEntity('ASSET', 12)).toBeNull();
    expect(pipeline.resolveProjectIdForShot).toHaveBeenCalledWith(11);
  });
});

describe('listFavorites', () => {
  it("reads the user's rows newest first and re-filters them by access", async () => {
    db.favorite.findMany.mockResolvedValue([
      { id: 1, targetType: 'core.folder', targetId: 40 },
      { id: 2, targetType: 'core.project', targetId: 5 },
      { id: 3, targetType: 'core.folder', targetId: 99 },
    ]);
    resolveFavorites.mockResolvedValue([{ id: 1, label: 'AAA_010' }]);
    const out = await listFavorites({ id: 7, role: 'ARTIST' });
    expect(db.favorite.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 7 }, orderBy: { createdAt: 'desc' } }),
    );
    // Read back with V2's names; a folder that is no longer an entity is left out.
    expect(resolveFavorites).toHaveBeenCalledWith(7, 'ARTIST', [
      { id: 1, type: 'SHOT', entityId: 4 },
      { id: 2, type: 'PROJECT', entityId: 5 },
    ]);
    expect(out).toEqual([{ id: 1, label: 'AAA_010' }]);
  });
});

describe('addFavorite / removeFavorite', () => {
  it("upserts on the shot's folder and answers with V2's names", async () => {
    const createdAt = new Date('2026-12-05T00:00:00Z');
    db.favorite.upsert.mockResolvedValue({ id: 3, userId: 7, createdAt });
    expect(await addFavorite(7, 'SHOT', 4)).toEqual({
      id: 3,
      userId: 7,
      type: 'SHOT',
      entityId: 4,
      createdAt,
    });
    expect(db.favorite.upsert).toHaveBeenCalledWith({
      where: { userId_targetType_targetId: { userId: 7, targetType: 'core.folder', targetId: 40 } },
      update: {},
      create: { userId: 7, targetType: 'core.folder', targetId: 40 },
    });
  });

  it('stores a project as core.project, without a folder lookup', async () => {
    db.favorite.upsert.mockResolvedValue({ id: 4, userId: 7, createdAt: new Date() });
    await addFavorite(7, 'PROJECT', 5);
    expect(db.favorite.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { userId: 7, targetType: 'core.project', targetId: 5 } }),
    );
  });

  it('removal is scoped to the user and idempotent', async () => {
    db.favorite.deleteMany.mockResolvedValue({ count: 0 });
    await expect(removeFavorite(7, 'SHOT', 4)).resolves.toBeUndefined();
    expect(db.favorite.deleteMany).toHaveBeenCalledWith({
      where: { userId: 7, targetType: 'core.folder', targetId: 40 },
    });
  });
});
