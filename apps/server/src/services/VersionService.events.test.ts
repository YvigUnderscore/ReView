// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * `version.published` is the event a studio subscribes to first, and it only went out from the v1 route: publishing from
 * the interface, through a batch patch or through "publish all" woke no subscriber. These tests pin the emission from the
 * service, and the fact that it follows a transition: setting a published version to published again is not a publication.
 */
vi.mock('../lib/prisma.js', () => {
  const prisma = {
    version: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn(() => Promise.resolve([])),
    },
    mediaFile: { findMany: vi.fn(() => Promise.resolve([])) },
    project: { findFirst: vi.fn().mockResolvedValue({ status: 'ACTIVE' }) },
    shotgridConnection: { findUnique: vi.fn() },
    task: { findUnique: vi.fn() },
    asset: { findUnique: vi.fn() },
    // A version write runs in a transaction (stack lookup + insert): the mock hands itself as `tx`.
    $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
  };
  return { prisma };
});
// The stack lookup is SQL (covered by version-stack-writes.itest.ts).
vi.mock('../lib/versionStack.js', () => ({ resolveVersionStack: vi.fn(() => Promise.resolve(1)) }));
vi.mock('./SocketService.js', () => ({ emitToProject: vi.fn() }));
// The parent the socket event names is read back through the version's media (phase 2b).
vi.mock('../lib/versionParent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/versionParent.js')>()),
  versionParentIds: vi.fn(() => Promise.resolve({ taskId: null, assetId: null })),
}));
vi.mock('./AuditService.js', () => ({ logAudit: vi.fn() }));
vi.mock('./ApiEventService.js', () => ({ publish: vi.fn() }));
vi.mock('../lib/blob-store/index.js', () => ({ blobStore: { getPresignedGetUrl: vi.fn() } }));
vi.mock('./MediaService.js', () => ({ publish: vi.fn(), syncVersionPublication: vi.fn() }));
vi.mock('../lib/trash.js', () => ({
  softDeleteVersion: vi.fn(),
  restoreVersion: vi.fn(),
  purgeVersion: vi.fn(),
}));
vi.mock('../lib/projectGuard.js', () => ({ assertProjectWritable: vi.fn() }));
vi.mock('../lib/projectRoles.js', () => ({
  assertCanContribute: vi.fn(),
  assertProjectManage: vi.fn(),
  isProjectManager: vi.fn(() => Promise.resolve(true)),
}));

import { create, publishAll, update } from './VersionService.js';
import { prisma } from '../lib/prisma.js';
import { publish } from './ApiEventService.js';
import { Role, VersionStatus } from '../generated/prisma/client.js';

const supervisor = { id: 2, role: Role.SUPERVISOR };

/** Row in `versionSelect` format. */
const versionRow = {
  id: 5,
  name: 'sh010_comp_v003',
  status: VersionStatus.PUBLISHED,
  published: true,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  author: null,
  reviewStatus: null,
  task: null,
  asset: null,
};

const eventsSent = () => vi.mocked(publish).mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('VersionService.update: publishing from the interface', () => {
  it('publishes version.published on the transition', async () => {
    vi.mocked(prisma.version.findUnique)
      .mockResolvedValueOnce({ authorId: 2, published: false } as never)
      .mockResolvedValueOnce(versionRow as never);
    vi.mocked(prisma.version.update).mockResolvedValue({ id: 5, published: true } as never);

    await update(supervisor, 3, 5, { status: VersionStatus.PUBLISHED });

    expect(eventsSent()).toEqual(['version.published']);
    expect(vi.mocked(publish).mock.calls[0]![1]).toMatchObject({
      projectId: 3,
      entityType: 'version',
      entityId: 5,
      actorId: 2,
    });
  });

  it('does not republish a version already published', async () => {
    vi.mocked(prisma.version.findUnique).mockResolvedValueOnce({ authorId: 2, published: true } as never);
    vi.mocked(prisma.version.update).mockResolvedValue({ id: 5, published: true } as never);

    await update(supervisor, 3, 5, { status: VersionStatus.PUBLISHED });

    expect(publish).not.toHaveBeenCalled();
  });

  it('stays silent for a simple rename', async () => {
    vi.mocked(prisma.version.findUnique).mockResolvedValueOnce({ authorId: 2, published: false } as never);
    vi.mocked(prisma.version.update).mockResolvedValue({ id: 5, published: false } as never);

    await update(supervisor, 3, 5, { name: 'sh010_comp_v004' });

    expect(publish).not.toHaveBeenCalled();
  });
});

describe('VersionService.publishAll: "publish all"', () => {
  it('publishes version.published when the version switches', async () => {
    vi.mocked(prisma.version.findUnique)
      .mockResolvedValueOnce({ id: 5, deletedAt: null, published: false } as never)
      .mockResolvedValueOnce(versionRow as never);
    vi.mocked(prisma.version.findUniqueOrThrow).mockResolvedValue({ id: 5, published: true } as never);

    await publishAll(supervisor, 3, 5);

    expect(eventsSent()).toEqual(['version.published']);
  });

  it('stays silent if the version was already published', async () => {
    vi.mocked(prisma.version.findUnique).mockResolvedValueOnce({
      id: 5,
      deletedAt: null,
      published: true,
    } as never);
    vi.mocked(prisma.version.findUniqueOrThrow).mockResolvedValue({ id: 5, published: true } as never);

    await publishAll(supervisor, 3, 5);

    expect(publish).not.toHaveBeenCalled();
  });
});

describe('VersionService.create', () => {
  it('publie version.created', async () => {
    vi.mocked(prisma.version.create).mockResolvedValue({ id: 5, taskId: 1, assetId: null } as never);
    vi.mocked(prisma.version.findUnique).mockResolvedValueOnce(versionRow as never);

    await create(supervisor, 3, { taskId: 1, name: 'sh010_comp_v003' });

    expect(eventsSent()).toEqual(['version.created']);
  });
});
