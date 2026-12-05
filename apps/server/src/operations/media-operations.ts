// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createMedia,
  folderProjectId,
  mediaProjectId,
  moveMedia,
  renameMedia,
  restoreMedia,
  trashMedia,
  treeName,
} from '@review/core-server';
import { z } from 'zod';
import { type CoreOperation, type CoreTx, defineCoreOperation } from './core-transaction.js';
import { assertMediaNotPipeline } from './pipeline-guard.js';
import { mediaRecord, targetId, treeBatch } from './tree-schemas.js';

/**
 * The core tree's media (version stack) operations (phase 2b). Creating a media is what an upload
 * does, so a contributor may (`write`); renaming, moving and trashing are a supervisor's (`manage`).
 * Served under `/api/stacks`: `/api/media/:id` is still V2's file of a version (`MediaFile`).
 * Media built from the V2 pipeline are refused (see `pipeline-guard`).
 */

/** The media's project, trashed media included (restore); a media that does not exist is a 404. */
const mediaAccess = {
  kind: 'project' as const,
  intent: 'manage' as const,
  project: (input: { id: number }, tx: CoreTx) => mediaProjectId(tx.db, input.id),
};

export const mediaCreate = defineCoreOperation({
  id: 'media.create',
  summary: 'Create an empty media (version stack) in a folder; uploads add its versions',
  input: z.object({ folderId: z.number().int().positive(), name: treeName }),
  output: z.object({ media: mediaRecord }),
  scope: 'media:write',
  access: {
    kind: 'project',
    intent: 'write',
    project: (input, tx) => folderProjectId(tx.db, input.folderId),
  },
  flags: { readOnly: false, destructive: false, idempotent: false },
  emits: {
    type: 'media.created',
    payload: z.object({ mediaId: z.number(), projectId: z.number(), folderId: z.number(), name: z.string() }),
  },
  rest: { method: 'POST', path: '/api/stacks', successStatus: 201 },
  handler: async ({ input, tx, emit }) => {
    const media = await createMedia(tx.db, input.folderId, input.name);
    emit({ mediaId: media.id, projectId: media.projectId, folderId: media.folderId, name: media.name });
    return { media };
  },
});

export const mediaRename = defineCoreOperation({
  id: 'media.rename',
  summary: 'Rename a media; its name must be free among the live media of its folder',
  input: z.object({ id: targetId, name: treeName }),
  output: z.object({ media: mediaRecord }),
  scope: 'media:write',
  access: mediaAccess,
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: {
    type: 'media.renamed',
    payload: z.object({
      mediaId: z.number(),
      projectId: z.number(),
      name: z.string(),
      previousName: z.string(),
    }),
  },
  rest: { method: 'PATCH', path: '/api/stacks/:id' },
  handler: async ({ input, tx, emit }) => {
    await assertMediaNotPipeline(tx, input.id);
    const { media, previousName, changed } = await renameMedia(tx.db, input.id, input.name);
    if (changed) emit({ mediaId: media.id, projectId: media.projectId, name: media.name, previousName });
    return { media };
  },
});

export const mediaMove = defineCoreOperation({
  id: 'media.move',
  summary: 'Move a media, with its versions, to another folder of its project',
  input: z.object({ id: targetId, folderId: z.number().int().positive() }),
  output: z.object({ media: mediaRecord }),
  scope: 'media:write',
  access: mediaAccess,
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: {
    type: 'media.moved',
    payload: z.object({
      mediaId: z.number(),
      projectId: z.number(),
      folderId: z.number(),
      previousFolderId: z.number(),
    }),
  },
  rest: { method: 'POST', path: '/api/stacks/:id/move' },
  handler: async ({ input, tx, emit }) => {
    await assertMediaNotPipeline(tx, input.id);
    const { media, previousFolderId, changed } = await moveMedia(tx.db, input.id, input.folderId);
    if (changed)
      emit({ mediaId: media.id, projectId: media.projectId, folderId: media.folderId, previousFolderId });
    return { media };
  },
});

const batchPayload = treeBatch.extend({ mediaId: z.number(), projectId: z.number() });

export const mediaDelete = defineCoreOperation({
  id: 'media.delete',
  summary: 'Move a media to the trash with its versions, as one batch',
  input: z.object({ id: targetId }),
  output: z.object({ media: mediaRecord }).extend(treeBatch.shape),
  scope: 'media:write',
  access: mediaAccess,
  flags: { readOnly: false, destructive: true, idempotent: false },
  emits: { type: 'media.trashed', payload: batchPayload },
  rest: { method: 'DELETE', path: '/api/stacks/:id' },
  handler: async ({ input, tx, emit }) => {
    await assertMediaNotPipeline(tx, input.id);
    const trashed = await trashMedia(tx.db, input.id);
    const { media, ...batch } = trashed;
    emit({ mediaId: media.id, projectId: media.projectId, ...batch });
    return trashed;
  },
});

export const mediaRestore = defineCoreOperation({
  id: 'media.restore',
  summary: 'Bring a media back from the trash with its versions trashed with it, and its trashed folders',
  input: z.object({ id: targetId }),
  output: z.object({ media: mediaRecord }).extend(treeBatch.shape),
  scope: 'media:write',
  access: mediaAccess,
  flags: { readOnly: false, destructive: false, idempotent: false },
  emits: { type: 'media.restored', payload: batchPayload },
  rest: { method: 'POST', path: '/api/stacks/:id/restore' },
  handler: async ({ input, tx, emit }) => {
    await assertMediaNotPipeline(tx, input.id);
    const restored = await restoreMedia(tx.db, input.id);
    const { media, ...batch } = restored;
    emit({ mediaId: media.id, projectId: media.projectId, ...batch });
    return restored;
  },
});

export const MEDIA_OPERATIONS: readonly CoreOperation[] = [
  mediaCreate,
  mediaRename,
  mediaMove,
  mediaDelete,
  mediaRestore,
];
