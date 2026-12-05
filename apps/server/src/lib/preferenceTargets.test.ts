// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db } = vi.hoisted(() => ({
  db: {
    shot: { findMany: vi.fn() },
    sequence: { findMany: vi.fn() },
    asset: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
  },
}));

vi.mock('./prisma.js', () => ({ prisma: db }));

import {
  CORE_FOLDER,
  entitiesOfFolders,
  folderIdsAboveVersion,
  folderIdsOf,
  folderTargetOf,
} from './preferenceTargets.js';

beforeEach(() => {
  vi.clearAllMocks();
  db.shot.findMany.mockResolvedValue([]);
  db.sequence.findMany.mockResolvedValue([]);
  db.asset.findMany.mockResolvedValue([]);
});

describe('folderIdsOf', () => {
  it('reads nothing for no ids', async () => {
    expect(await folderIdsOf('SHOT', [])).toEqual(new Map());
    expect(db.shot.findMany).not.toHaveBeenCalled();
  });

  it('reads each V2 type from its own table and leaves folderless rows out', async () => {
    db.shot.findMany.mockResolvedValue([
      { id: 1, folderId: 10 },
      { id: 2, folderId: null },
    ]);
    db.sequence.findMany.mockResolvedValue([{ id: 3, folderId: 30 }]);
    db.asset.findMany.mockResolvedValue([{ id: 4, folderId: 40 }]);

    expect(await folderIdsOf('SHOT', [1, 2])).toEqual(new Map([[1, 10]]));
    expect(await folderIdsOf('SEQUENCE', [3])).toEqual(new Map([[3, 30]]));
    expect(await folderIdsOf('ASSET', [4])).toEqual(new Map([[4, 40]]));
    expect(db.shot.findMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] }, folderId: { not: null } },
      select: { id: true, folderId: true },
    });
  });
});

describe('folderTargetOf', () => {
  it('stores an entity as its folder', async () => {
    db.asset.findMany.mockResolvedValue([{ id: 4, folderId: 40 }]);
    expect(await folderTargetOf('ASSET', 4)).toEqual({ targetType: CORE_FOLDER, targetId: 40 });
  });

  it('is null for an entity without a folder or that does not exist', async () => {
    expect(await folderTargetOf('SHOT', 9)).toBeNull();
  });
});

describe('entitiesOfFolders', () => {
  it('reads nothing for no folders', async () => {
    expect(await entitiesOfFolders([])).toEqual(new Map());
    expect(db.sequence.findMany).not.toHaveBeenCalled();
  });

  it('names the sequence, shot or asset each folder is, and leaves other folders out', async () => {
    db.sequence.findMany.mockResolvedValue([{ id: 3, folderId: 30 }]);
    db.shot.findMany.mockResolvedValue([
      { id: 1, folderId: 10 },
      { id: 2, folderId: null },
    ]);
    db.asset.findMany.mockResolvedValue([{ id: 4, folderId: 40 }]);

    expect(await entitiesOfFolders([10, 30, 40, 99])).toEqual(
      new Map([
        [30, { type: 'SEQUENCE', id: 3 }],
        [10, { type: 'SHOT', id: 1 }],
        [40, { type: 'ASSET', id: 4 }],
      ]),
    );
  });
});

describe('folderIdsAboveVersion', () => {
  it('returns the folder ids the query finds', async () => {
    db.$queryRaw.mockResolvedValue([{ id: 1 }, { id: 5 }]);
    expect(await folderIdsAboveVersion(7)).toEqual([1, 5]);
  });
});
