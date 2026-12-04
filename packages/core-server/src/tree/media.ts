// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { restoreVersions, trashVersions } from './folders.js';
import {
  assertAncestorsRestorable,
  folderNotFound,
  type FolderState,
  lockProjectTree,
  type MediaRecord,
  type MediaState,
  mediaNameTaken,
  mediaNotFound,
  mediaProjectId,
  mediaRecord,
  nameTaken,
  notTrashed,
  readFolder,
  readMedia,
  restoreAncestors,
  type TreeBatch,
  type TreeDb,
  trashedAncestors,
} from './shared.js';

/**
 * Media (version stack) writes, under the same project tree lock as the folders: a media's folder
 * cannot be trashed or moved between the check and the write.
 */

async function lockedMedia(db: TreeDb, id: number): Promise<MediaState> {
  const projectId = await mediaProjectId(db, id);
  if (projectId === null) throw mediaNotFound();
  await lockProjectTree(db, projectId);
  const state = await readMedia(db, id);
  if (state === undefined) throw mediaNotFound();
  return state;
}

async function liveFolder(db: TreeDb, id: number, projectId?: number): Promise<FolderState> {
  const folder = await readFolder(db, id);
  if (folder?.deletedAt !== null) throw folderNotFound();
  if (projectId !== undefined && folder.projectId !== projectId) throw folderNotFound();
  return folder;
}

async function nextMediaOrder(db: TreeDb, folderId: number): Promise<number> {
  const row = await db
    .selectFrom('media')
    .select(sql<number>`coalesce(max("order") + 1, 0)::int`.as('next'))
    .where('folder_id', '=', folderId)
    .executeTakeFirstOrThrow();
  return row.next;
}

async function reread(db: TreeDb, id: number): Promise<MediaRecord> {
  const state = await readMedia(db, id);
  if (state === undefined) throw mediaNotFound();
  return mediaRecord(state);
}

/** Creates an empty media in a live folder; its versions come from uploads. */
export async function createMedia(db: TreeDb, folderId: number, name: string): Promise<MediaRecord> {
  const projectId = (await liveFolder(db, folderId)).projectId;
  await lockProjectTree(db, projectId);
  // Read again under the lock: the folder may have been trashed in between.
  await liveFolder(db, folderId);
  if (await mediaNameTaken(db, folderId, name)) throw nameTaken(name);
  const order = await nextMediaOrder(db, folderId);
  const { id } = await db
    .insertInto('media')
    .values({
      project_id: projectId,
      folder_id: folderId,
      name,
      order,
      head_version_id: null,
      updated_at: sql<Date>`now()`,
      deleted_at: null,
      deleted_batch_id: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return reread(db, id);
}

export async function renameMedia(
  db: TreeDb,
  id: number,
  name: string,
): Promise<{ media: MediaRecord; previousName: string; changed: boolean }> {
  const state = await lockedMedia(db, id);
  if (state.deletedAt !== null) throw mediaNotFound();
  if (state.name === name) return { media: mediaRecord(state), previousName: name, changed: false };
  if (await mediaNameTaken(db, state.folderId, name, id)) throw nameTaken(name);
  await db
    .updateTable('media')
    .set({ name, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute();
  return { media: await reread(db, id), previousName: state.name, changed: true };
}

/** Moves a media, with its versions, to another live folder of the same project. */
export async function moveMedia(
  db: TreeDb,
  id: number,
  folderId: number,
): Promise<{ media: MediaRecord; previousFolderId: number; changed: boolean }> {
  const state = await lockedMedia(db, id);
  if (state.deletedAt !== null) throw mediaNotFound();
  if (state.folderId === folderId) {
    return { media: mediaRecord(state), previousFolderId: folderId, changed: false };
  }
  await liveFolder(db, folderId, state.projectId);
  if (await mediaNameTaken(db, folderId, state.name, id)) throw nameTaken(state.name);
  const order = await nextMediaOrder(db, folderId);
  await db
    .updateTable('media')
    .set({ folder_id: folderId, order, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute();
  return { media: await reread(db, id), previousFolderId: state.folderId, changed: true };
}

/** Trashes a media and its live versions with one batch id. */
export async function trashMedia(db: TreeDb, id: number): Promise<{ media: MediaRecord } & TreeBatch> {
  const state = await lockedMedia(db, id);
  if (state.deletedAt !== null) throw mediaNotFound();
  const batchId = randomUUID();
  await db
    .updateTable('media')
    .set({ deleted_at: sql`now()`, deleted_batch_id: batchId, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute();
  const versionIds = await trashVersions(db, [id], batchId);
  return { media: await reread(db, id), batchId, folderIds: [], mediaIds: [id], versionIds };
}

/**
 * Restores a trashed media with the versions trashed together with it, and its folder's trashed
 * ancestors (the folder included) alone.
 */
export async function restoreMedia(db: TreeDb, id: number): Promise<{ media: MediaRecord } & TreeBatch> {
  const state = await lockedMedia(db, id);
  if (state.deletedAt === null) throw notTrashed();
  const folder = await readFolder(db, state.folderId);
  if (folder === undefined) throw folderNotFound();
  const ancestors = [
    ...(await trashedAncestors(db, folder.path)),
    ...(folder.deletedAt === null ? [] : [folder]),
  ];
  await assertAncestorsRestorable(db, ancestors);
  if (await mediaNameTaken(db, state.folderId, state.name, id)) throw nameTaken(state.name);
  const folderIds = await restoreAncestors(db, ancestors);
  await db
    .updateTable('media')
    .set({ deleted_at: null, deleted_batch_id: null, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute();
  // A media trashed before batches existed comes back alone.
  const batchId = state.deletedBatchId ?? randomUUID();
  const versionIds = state.deletedBatchId === null ? [] : await restoreVersions(db, [id], batchId);
  return { media: await reread(db, id), batchId, folderIds, mediaIds: [id], versionIds };
}
