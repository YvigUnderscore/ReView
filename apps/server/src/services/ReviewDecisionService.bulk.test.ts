// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    reviewStatus: { count: vi.fn(), createMany: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
    reviewDecision: { findMany: vi.fn() },
    version: { findFirst: vi.fn() },
    mediaObject: { findFirst: vi.fn() },
    shotgridConnection: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock('./SocketService.js', () => ({ emitToProject: vi.fn() }));
vi.mock('./AuditService.js', () => ({ logAudit: vi.fn() }));
vi.mock('./NotificationService.js', () => ({ notify: vi.fn() }));
vi.mock('./WatchService.js', () => ({ notifyWatchers: vi.fn().mockResolvedValue([]) }));
vi.mock('./ChatNotifyService.js', () => ({ notifyChat: vi.fn() }));
vi.mock('./ApiEventService.js', () => ({ publish: vi.fn() }));
vi.mock('./shotgrid/ShotgridPushService.js', () => ({ enqueuePush: vi.fn() }));
vi.mock('../lib/pipeline.js', () => ({ resolveProjectIdForVersion: vi.fn() }));
vi.mock('../lib/projectRoles.js', () => ({ assertProjectManage: vi.fn() }));

import { decideMany } from './ReviewDecisionService.js';
import { prisma } from '../lib/prisma.js';
import { resolveProjectIdForVersion } from '../lib/pipeline.js';
import { assertProjectManage } from '../lib/projectRoles.js';
import { notifyChat } from './ChatNotifyService.js';
import { Role } from '../generated/prisma/client.js';

const supervisor = { id: 2, role: Role.SUPERVISOR };
const approved = { id: 7, name: 'Approved', isApproval: true, isRetake: false };

/** Versions 100 and 101 live in project 5, version 102 in project 9. */
const projectOfVersion: Record<number, number> = { 100: 5, 101: 5, 102: 9 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.reviewStatus.findUnique).mockResolvedValue(approved as never);
  // Studio vocabulary: `listStatusesForProject` falls back to a standalone project here.
  vi.mocked(prisma.reviewStatus.count).mockResolvedValue(4);
  vi.mocked(prisma.reviewStatus.findMany).mockResolvedValue([approved] as never);
  vi.mocked(prisma.shotgridConnection.findUnique).mockResolvedValue(null);
  vi.mocked(resolveProjectIdForVersion).mockImplementation((id: number) =>
    Promise.resolve(projectOfVersion[id] ?? null),
  );
  vi.mocked(assertProjectManage).mockResolvedValue(undefined);
  vi.mocked(prisma.version.findFirst).mockImplementation(
    (args: unknown) =>
      Promise.resolve({
        id: (args as { where: { id: number } }).where.id,
        name: 'v01',
        authorId: null,
      }) as never,
  );
  vi.mocked(prisma.mediaObject.findFirst).mockResolvedValue(null);
  vi.mocked(prisma.$transaction).mockResolvedValue({ id: 1 });
});

describe('decideMany', () => {
  it('sets the decision on each version and checks only once per project', async () => {
    const r = await decideMany(supervisor, [100, 101, 102], 7, 'ok pour moi');
    expect(r).toEqual({ updated: 3, failed: 0 });
    // Three versions, two projects: two supervision checks, not three.
    expect(vi.mocked(assertProjectManage).mock.calls.map((c) => c[2])).toEqual([5, 9]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
  });

  it('announces only one mail line for the whole batch', async () => {
    await decideMany(supervisor, [100, 101, 102], 7);
    expect(notifyChat).toHaveBeenCalledTimes(1);
  });

  it('counts as failed the versions of a project one does not supervise', async () => {
    vi.mocked(assertProjectManage).mockImplementation((_u, _r, projectId: number) =>
      projectId === 9 ? Promise.reject(new Error('403')) : Promise.resolve(undefined),
    );
    const r = await decideMany(supervisor, [100, 101, 102], 7);
    expect(r).toEqual({ updated: 2, failed: 1 });
  });

  it('counts as failed a status missing from the project vocabulary', async () => {
    // The status exists in the studio, but the linked project does not offer its id.
    vi.mocked(prisma.shotgridConnection.findUnique).mockResolvedValue({
      active: true,
      settings: { versionStatusMap: { app: 99 } },
    } as never);
    const r = await decideMany(supervisor, [100, 102], 7);
    expect(r).toEqual({ updated: 0, failed: 2 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses the whole batch if the status itself does not exist', async () => {
    vi.mocked(prisma.reviewStatus.findUnique).mockResolvedValue(null);
    await expect(decideMany(supervisor, [100], 999)).rejects.toThrow();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('counts as failed a version whose project cannot be found', async () => {
    const r = await decideMany(supervisor, [404], 7);
    expect(r).toEqual({ updated: 0, failed: 1 });
    expect(assertProjectManage).not.toHaveBeenCalled();
  });
});
