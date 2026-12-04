// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  type Caller,
  type EmittedEvent,
  kyselyOnTransaction,
  type OperationHost,
  runOperation,
} from '@review/core-server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreDatabase, CoreTx } from './core-transaction.js';

/**
 * The folder and media operations without a database: the tree functions and the pipeline guard
 * are replaced, so what is checked is the declaration (access, output and event shapes) and what
 * each handler emits. The tree itself is tested end to end in `folder-media-operations.itest.ts`.
 */

const tree = vi.hoisted(() => ({
  createFolder: vi.fn(),
  renameFolder: vi.fn(),
  moveFolder: vi.fn(),
  trashFolder: vi.fn(),
  restoreFolder: vi.fn(),
  createMedia: vi.fn(),
  renameMedia: vi.fn(),
  moveMedia: vi.fn(),
  trashMedia: vi.fn(),
  restoreMedia: vi.fn(),
  folderProjectId: vi.fn(),
  mediaProjectId: vi.fn(),
}));

vi.mock('@review/core-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@review/core-server')>()),
  ...tree,
}));

const guard = vi.hoisted(() => ({ assertFolderNotPipeline: vi.fn(), assertMediaNotPipeline: vi.fn() }));
vi.mock('./pipeline-guard.js', () => guard);

const { FOLDER_OPERATIONS } = await import('./folder-operations.js');
const { MEDIA_OPERATIONS } = await import('./media-operations.js');

const PROJECT = 7;
const NOW = new Date('2026-12-04T10:00:00Z');
const BATCH = '5f0c6c1e-8a51-4c43-9a43-3c6f8b2d9e10';

const folder = (overrides: object = {}) => ({
  id: 11,
  projectId: PROJECT,
  parentId: 10,
  path: '10.11',
  name: 'SQ010',
  order: 0,
  createdById: 1,
  createdAt: NOW,
  updatedAt: NOW,
  deletedAt: null,
  ...overrides,
});

const media = (overrides: object = {}) => ({
  id: 21,
  projectId: PROJECT,
  folderId: 11,
  name: 'clip',
  order: 0,
  headVersionId: null,
  createdAt: NOW,
  updatedAt: NOW,
  deletedAt: null,
  ...overrides,
});

const batch = { batchId: BATCH, folderIds: [11], mediaIds: [21], versionIds: [31, 32] };

const caller: Caller = { userId: 1, role: 'SUPERVISOR' };
let events: EmittedEvent[];
let checkedProjects: { projectId: number; intent: string }[];

const host: OperationHost<CoreTx> = {
  transaction: (work) =>
    work({
      prisma: {} as CoreTx['prisma'],
      db: kyselyOnTransaction<CoreDatabase>({
        $executeRawUnsafe: () => Promise.resolve(0),
        $queryRawUnsafe: () => Promise.resolve([]),
      }),
    }),
  hasScope: () => true,
  assertProjectAccess: (_caller, projectId, intent) => {
    checkedProjects.push({ projectId, intent });
    return Promise.resolve();
  },
  appendEvent: (_tx, event) => {
    events.push(event);
    return Promise.resolve();
  },
  afterCommitFailed: () => undefined,
};

const operation = (id: string) => {
  const found = [...FOLDER_OPERATIONS, ...MEDIA_OPERATIONS].find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no operation ${id}`);
  return found;
};

beforeEach(() => {
  events = [];
  checkedProjects = [];
  vi.clearAllMocks();
  tree.folderProjectId.mockResolvedValue(PROJECT);
  tree.mediaProjectId.mockResolvedValue(PROJECT);
});

describe('folder operations', () => {
  it('folder.create checks the project named in the input and records its creator', async () => {
    tree.createFolder.mockResolvedValue(folder());
    const output = await runOperation(
      host,
      operation('folder.create'),
      { projectId: PROJECT, name: ' SQ010 ' },
      caller,
    );
    expect(output).toEqual({ folder: folder() });
    expect(tree.createFolder).toHaveBeenCalledWith(expect.anything(), {
      projectId: PROJECT,
      parentId: null,
      name: 'SQ010',
      createdById: 1,
    });
    expect(checkedProjects).toEqual([{ projectId: PROJECT, intent: 'manage' }]);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'folder.created',
        payload: { folderId: 11, projectId: PROJECT, parentId: 10, name: 'SQ010' },
      }),
    ]);
  });

  it('folder.rename and folder.move emit only when something changed', async () => {
    tree.renameFolder.mockResolvedValueOnce({ folder: folder(), previousName: 'old', changed: true });
    tree.renameFolder.mockResolvedValueOnce({ folder: folder(), previousName: 'SQ010', changed: false });
    tree.moveFolder.mockResolvedValueOnce({ folder: folder(), previousParentId: null, changed: true });
    tree.moveFolder.mockResolvedValueOnce({ folder: folder(), previousParentId: 10, changed: false });
    for (let run = 0; run < 2; run += 1) {
      await runOperation(host, operation('folder.rename'), { id: '11', name: 'SQ010' }, caller);
      await runOperation(host, operation('folder.move'), { id: '11', parentId: 10 }, caller);
    }
    expect(events.map((event) => event.type)).toEqual(['folder.renamed', 'folder.moved']);
    expect(events[1]?.payload).toEqual({
      folderId: 11,
      projectId: PROJECT,
      parentId: 10,
      previousParentId: null,
      path: '10.11',
    });
    expect(guard.assertFolderNotPipeline).toHaveBeenCalledTimes(4);
  });

  it('folder.delete and folder.restore answer and log the batch', async () => {
    tree.trashFolder.mockResolvedValue({ folder: folder({ deletedAt: NOW }), ...batch });
    tree.restoreFolder.mockResolvedValue({ folder: folder(), ...batch });
    const trashed = await runOperation(host, operation('folder.delete'), { id: '11' }, caller);
    expect(trashed).toMatchObject(batch);
    await runOperation(host, operation('folder.restore'), { id: '11' }, caller);
    expect(events.map((event) => [event.type, event.payload])).toEqual([
      ['folder.trashed', { folderId: 11, projectId: PROJECT, ...batch }],
      ['folder.restored', { folderId: 11, projectId: PROJECT, ...batch }],
    ]);
  });

  it('answers 404 for a folder that does not exist, before the guard', async () => {
    tree.folderProjectId.mockResolvedValue(null);
    await expect(runOperation(host, operation('folder.delete'), { id: '99' }, caller)).rejects.toMatchObject({
      status: 404,
    });
    expect(guard.assertFolderNotPipeline).not.toHaveBeenCalled();
  });
});

describe('media operations', () => {
  it('media.create is a contributor action on the folder’s project', async () => {
    tree.createMedia.mockResolvedValue(media());
    const output = await runOperation(
      host,
      operation('media.create'),
      { folderId: 11, name: 'clip' },
      caller,
    );
    expect(output).toEqual({ media: media() });
    expect(tree.folderProjectId).toHaveBeenCalledWith(expect.anything(), 11);
    expect(checkedProjects).toEqual([{ projectId: PROJECT, intent: 'write' }]);
    expect(events[0]?.payload).toEqual({ mediaId: 21, projectId: PROJECT, folderId: 11, name: 'clip' });
  });

  it('media.rename and media.move emit only when something changed', async () => {
    tree.renameMedia.mockResolvedValueOnce({ media: media(), previousName: 'old', changed: true });
    tree.renameMedia.mockResolvedValueOnce({ media: media(), previousName: 'clip', changed: false });
    tree.moveMedia.mockResolvedValueOnce({ media: media(), previousFolderId: 12, changed: true });
    tree.moveMedia.mockResolvedValueOnce({ media: media(), previousFolderId: 11, changed: false });
    for (let run = 0; run < 2; run += 1) {
      await runOperation(host, operation('media.rename'), { id: '21', name: 'clip' }, caller);
      await runOperation(host, operation('media.move'), { id: '21', folderId: 11 }, caller);
    }
    expect(events.map((event) => [event.type, event.payload])).toEqual([
      ['media.renamed', { mediaId: 21, projectId: PROJECT, name: 'clip', previousName: 'old' }],
      ['media.moved', { mediaId: 21, projectId: PROJECT, folderId: 11, previousFolderId: 12 }],
    ]);
    expect(checkedProjects.every((check) => check.intent === 'manage')).toBe(true);
    expect(guard.assertMediaNotPipeline).toHaveBeenCalledTimes(4);
  });

  it('media.delete and media.restore answer and log the batch', async () => {
    tree.trashMedia.mockResolvedValue({ media: media({ deletedAt: NOW }), ...batch });
    tree.restoreMedia.mockResolvedValue({ media: media(), ...batch });
    await runOperation(host, operation('media.delete'), { id: '21' }, caller);
    const restored = await runOperation(host, operation('media.restore'), { id: '21' }, caller);
    expect(restored).toMatchObject({ media: media(), ...batch });
    expect(events.map((event) => event.type)).toEqual(['media.trashed', 'media.restored']);
  });

  it('refuses what the pipeline guard refuses, and writes nothing', async () => {
    guard.assertMediaNotPipeline.mockRejectedValueOnce(new Error('pipeline'));
    await expect(runOperation(host, operation('media.delete'), { id: '21' }, caller)).rejects.toThrow(
      'pipeline',
    );
    expect(tree.trashMedia).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});
