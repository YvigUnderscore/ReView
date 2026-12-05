// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    entityVisit: { findMany: vi.fn(), upsert: vi.fn() },
    shot: { findMany: vi.fn() },
    sequence: { findMany: vi.fn() },
    asset: { findMany: vi.fn() },
    $executeRaw: vi.fn(),
  },
}));
// The folder lookup is SQL (covered by preference-targets.itest.ts): entity n is folder n × 10 here.
vi.mock('../lib/preferenceTargets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/preferenceTargets.js')>()),
  folderIdsOf: vi.fn((_type: string, ids: number[]) =>
    Promise.resolve(new Map(ids.map((id) => [id, id * 10]))),
  ),
}));
vi.mock('../lib/entityFreshness.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/entityFreshness.js')>();
  return { ...real, activityByShot: vi.fn(), activityBySequence: vi.fn(), activityByAsset: vi.fn() };
});

import {
  markManyVisited,
  markVisited,
  unseenByAsset,
  unseenBySequence,
  unseenByShot,
  visitableIdsOfProject,
  visitedAtFor,
} from './EntityVisitService.js';
import { prisma } from '../lib/prisma.js';
import { folderIdsOf } from '../lib/preferenceTargets.js';
import { activityByAsset, activityBySequence, activityByShot } from '../lib/entityFreshness.js';

const d = (iso: string) => new Date(iso);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('visitedAtFor', () => {
  it('a single query for the whole page', async () => {
    vi.mocked(prisma.entityVisit.findMany).mockResolvedValue([
      { targetId: 30, visitedAt: d('2026-02-01T00:00:00Z') },
    ] as never);
    const out = await visitedAtFor(1, 'SHOT', [3, 4, 5]);
    expect(prisma.entityVisit.findMany).toHaveBeenCalledTimes(1);
    // Read on the shots' folders, answered by shot id.
    expect(prisma.entityVisit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 1, targetType: 'core.folder', targetId: { in: [30, 40, 50] } },
      }),
    );
    expect(out.get(3)).toEqual(d('2026-02-01T00:00:00Z'));
    expect(out.has(4)).toBe(false);
  });

  it('empty page: no query', async () => {
    expect((await visitedAtFor(1, 'SHOT', [])).size).toBe(0);
    expect(prisma.entityVisit.findMany).not.toHaveBeenCalled();
  });
});

describe('markVisited', () => {
  it("overwrites the date on the shot's folder — two openings do not make two rows", async () => {
    vi.mocked(prisma.$executeRaw).mockResolvedValue(1);
    const at = await markVisited(1, 'SHOT', 7);
    expect(folderIdsOf).toHaveBeenCalledWith('SHOT', [7]);
    const call = vi.mocked(prisma.$executeRaw).mock.calls[0] ?? [];
    expect(call.join(' ')).toContain('ON CONFLICT');
    expect(call).toContain(at);
    expect(call).toContainEqual([70]);
    expect(call).toContain('core.folder');
  });
});

describe('markManyVisited', () => {
  it('a single statement for the whole list, and it uses ON CONFLICT', async () => {
    vi.mocked(prisma.$executeRaw).mockResolvedValue(3);
    expect(await markManyVisited(1, 'SHOT', [7, 8, 9])).toBe(3);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    // A per-card `upsert` would have required two thousand round trips on a feature film; `deleteMany` +
    // `createMany` would have left a race on uniqueness.
    const sql = vi.mocked(prisma.$executeRaw).mock.calls.flat().join(' ');
    expect(sql).toContain('ON CONFLICT');
    expect(sql).toContain('DO UPDATE SET');
  });

  it('empty list: nothing is written', async () => {
    expect(await markManyVisited(1, 'SHOT', [])).toBe(0);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('visitableIdsOfProject', () => {
  it('excludes the trash and hidden items — "all" only targets what is listed', async () => {
    vi.mocked(prisma.shot.findMany).mockResolvedValue([{ id: 1 }, { id: 2 }] as never);
    expect(await visitableIdsOfProject(5, 'SHOT')).toEqual([1, 2]);
    expect(prisma.shot.findMany).toHaveBeenCalledWith({
      where: { projectId: 5, deletedAt: null, hiddenAt: null },
      select: { id: true },
    });
  });

  it('covers the three lists that carry the button', async () => {
    vi.mocked(prisma.sequence.findMany).mockResolvedValue([{ id: 8 }] as never);
    vi.mocked(prisma.asset.findMany).mockResolvedValue([{ id: 9 }] as never);
    expect(await visitableIdsOfProject(5, 'SEQUENCE')).toEqual([8]);
    expect(await visitableIdsOfProject(5, 'ASSET')).toEqual([9]);
  });
});

describe('unseenBy*: activity × visit composition', () => {
  it("compares the shot's activity with my visit", async () => {
    vi.mocked(activityByShot).mockResolvedValue(
      new Map([
        [1, d('2026-02-01T00:00:00Z')],
        [2, d('2026-02-01T00:00:00Z')],
      ]),
    );
    vi.mocked(prisma.entityVisit.findMany).mockResolvedValue([
      { targetId: 10, visitedAt: d('2026-03-01T00:00:00Z') },
    ] as never);
    const rows = [
      { id: 1, updatedAt: d('2026-01-01T00:00:00Z') },
      { id: 2, updatedAt: d('2026-01-01T00:00:00Z') },
    ];
    const out = await unseenByShot(42, rows);
    expect(out.get(1)).toBe(false);
    expect(out.get(2)).toBe(true);
  });

  it('queries the right target type for each family', async () => {
    vi.mocked(activityBySequence).mockResolvedValue(new Map());
    vi.mocked(activityByAsset).mockResolvedValue(new Map());
    vi.mocked(prisma.entityVisit.findMany).mockResolvedValue([] as never);
    const rows = [{ id: 1, updatedAt: d('2026-01-01T00:00:00Z') }];
    await unseenBySequence(42, rows);
    await unseenByAsset(42, rows);
    // Both read folders; the family picks which entity table gives the folder.
    expect(vi.mocked(folderIdsOf).mock.calls.map((c) => c[0])).toEqual(['SEQUENCE', 'ASSET']);
  });

  it('empty page: neither activity nor visits are requested', async () => {
    expect((await unseenByShot(42, [])).size).toBe(0);
    expect(activityByShot).not.toHaveBeenCalled();
    expect(prisma.entityVisit.findMany).not.toHaveBeenCalled();
  });
});
