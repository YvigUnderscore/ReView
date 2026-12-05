// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createFolder,
  folderProjectId,
  moveFolder,
  renameFolder,
  restoreFolder,
  trashFolder,
  treeName,
} from '@review/core-server';
import { z } from 'zod';
import { type CoreOperation, type CoreTx, defineCoreOperation } from './core-transaction.js';
import { assertFolderNotPipeline } from './pipeline-guard.js';
import { folderRecord, targetId, treeBatch } from './tree-schemas.js';

/**
 * The core tree's folder operations (phase 2b). Arranging a project's folders is a supervisor's
 * action, as creating a shot is in V2: every one needs the `manage` intent on the project.
 * Folders built from the V2 pipeline are refused (see `pipeline-guard`).
 */

/** The folder's project, trashed folders included (restore); a folder that does not exist is a 404. */
const folderAccess = {
  kind: 'project' as const,
  intent: 'manage' as const,
  project: (input: { id: number }, tx: CoreTx) => folderProjectId(tx.db, input.id),
};

export const folderCreate = defineCoreOperation({
  id: 'folder.create',
  summary: 'Create a folder at the top of a project or inside one of its folders',
  input: z.object({
    projectId: z.number().int().positive(),
    parentId: z.number().int().positive().nullable().default(null),
    name: treeName,
  }),
  output: z.object({ folder: folderRecord }),
  scope: 'folders:write',
  access: { kind: 'project', intent: 'manage', project: (input) => Promise.resolve(input.projectId) },
  flags: { readOnly: false, destructive: false, idempotent: false },
  emits: {
    type: 'folder.created',
    payload: z.object({
      folderId: z.number(),
      projectId: z.number(),
      parentId: z.number().nullable(),
      name: z.string(),
    }),
  },
  rest: { method: 'POST', path: '/api/folders', successStatus: 201 },
  handler: async ({ input, caller, tx, emit }) => {
    const folder = await createFolder(tx.db, { ...input, createdById: caller.userId });
    emit({ folderId: folder.id, projectId: folder.projectId, parentId: folder.parentId, name: folder.name });
    return { folder };
  },
});

export const folderRename = defineCoreOperation({
  id: 'folder.rename',
  summary: 'Rename a folder; its name must be free among the live folders beside it',
  input: z.object({ id: targetId, name: treeName }),
  output: z.object({ folder: folderRecord }),
  scope: 'folders:write',
  access: folderAccess,
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: {
    type: 'folder.renamed',
    payload: z.object({
      folderId: z.number(),
      projectId: z.number(),
      name: z.string(),
      previousName: z.string(),
    }),
  },
  rest: { method: 'PATCH', path: '/api/folders/:id' },
  handler: async ({ input, tx, emit }) => {
    await assertFolderNotPipeline(tx, input.id);
    const { folder, previousName, changed } = await renameFolder(tx.db, input.id, input.name);
    if (changed) emit({ folderId: folder.id, projectId: folder.projectId, name: folder.name, previousName });
    return { folder };
  },
});

export const folderMove = defineCoreOperation({
  id: 'folder.move',
  summary: 'Move a folder and everything in it under another folder of its project, or to the top',
  input: z.object({ id: targetId, parentId: z.number().int().positive().nullable() }),
  output: z.object({ folder: folderRecord }),
  scope: 'folders:write',
  access: folderAccess,
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: {
    type: 'folder.moved',
    payload: z.object({
      folderId: z.number(),
      projectId: z.number(),
      parentId: z.number().nullable(),
      previousParentId: z.number().nullable(),
      path: z.string(),
    }),
  },
  rest: { method: 'POST', path: '/api/folders/:id/move' },
  handler: async ({ input, tx, emit }) => {
    await assertFolderNotPipeline(tx, input.id);
    const { folder, previousParentId, changed } = await moveFolder(tx.db, input.id, input.parentId);
    if (changed) {
      emit({
        folderId: folder.id,
        projectId: folder.projectId,
        parentId: folder.parentId,
        previousParentId,
        path: folder.path,
      });
    }
    return { folder };
  },
});

const batchPayload = treeBatch.extend({ folderId: z.number(), projectId: z.number() });

export const folderDelete = defineCoreOperation({
  id: 'folder.delete',
  summary: 'Move a folder to the trash with everything in it (subfolders, media, versions), as one batch',
  input: z.object({ id: targetId }),
  output: z.object({ folder: folderRecord }).extend(treeBatch.shape),
  scope: 'folders:write',
  access: folderAccess,
  flags: { readOnly: false, destructive: true, idempotent: false },
  emits: { type: 'folder.trashed', payload: batchPayload },
  rest: { method: 'DELETE', path: '/api/folders/:id' },
  handler: async ({ input, tx, emit }) => {
    await assertFolderNotPipeline(tx, input.id);
    const trashed = await trashFolder(tx.db, input.id);
    const { folder, ...batch } = trashed;
    emit({ folderId: folder.id, projectId: folder.projectId, ...batch });
    return trashed;
  },
});

export const folderRestore = defineCoreOperation({
  id: 'folder.restore',
  summary: 'Bring a folder back from the trash with what was trashed with it, and its trashed parents',
  input: z.object({ id: targetId }),
  output: z.object({ folder: folderRecord }).extend(treeBatch.shape),
  scope: 'folders:write',
  access: folderAccess,
  flags: { readOnly: false, destructive: false, idempotent: false },
  emits: { type: 'folder.restored', payload: batchPayload },
  rest: { method: 'POST', path: '/api/folders/:id/restore' },
  handler: async ({ input, tx, emit }) => {
    await assertFolderNotPipeline(tx, input.id);
    const restored = await restoreFolder(tx.db, input.id);
    const { folder, ...batch } = restored;
    emit({ folderId: folder.id, projectId: folder.projectId, ...batch });
    return restored;
  },
});

export const FOLDER_OPERATIONS: readonly CoreOperation[] = [
  folderCreate,
  folderRename,
  folderMove,
  folderDelete,
  folderRestore,
];
