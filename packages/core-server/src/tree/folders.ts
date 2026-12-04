// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { OperationError } from '../operations/errors.js';
import { FOLDER_MAX_DEPTH } from './names.js';
import {
  assertAncestorsRestorable,
  type FolderRecord,
  type FolderState,
  folderNameTaken,
  folderNotFound,
  folderProjectId,
  folderRecord,
  lockProjectTree,
  nameTaken,
  notTrashed,
  readFolder,
  restoreAncestors,
  type TreeBatch,
  type TreeDb,
  trashedAncestors,
} from './shared.js';

/**
 * Folder writes, each under the project's tree lock (see `FOLDER_TREE_LOCK_KEY`): every check is
 * made on the state the write will commit on. The database triggers hold the same rules for any
 * other writer; the checks here give the caller a 4xx answer instead of a failed transaction.
 */

/** Locks the folder's project tree, then reads the folder; 404 when it does not exist. */
async function lockedFolder(db: TreeDb, id: number): Promise<FolderState> {
  const projectId = await folderProjectId(db, id);
  if (projectId === null) throw folderNotFound();
  await lockProjectTree(db, projectId);
  const state = await readFolder(db, id);
  if (state === undefined) throw folderNotFound();
  return state;
}

/** A live folder of the project, as a parent or a destination; 404 otherwise (no cross-project hint). */
async function liveFolderOfProject(db: TreeDb, id: number, projectId: number): Promise<FolderState> {
  const state = await readFolder(db, id);
  if (state?.projectId !== projectId || state.deletedAt !== null) throw folderNotFound();
  return state;
}

const treeTooDeep = (): OperationError =>
  new OperationError(
    409,
    'TREE_TOO_DEEP',
    `Folders cannot be nested more than ${String(FOLDER_MAX_DEPTH)} levels deep`,
  );

/** Next manual position among a parent's folders: appended after the last one. */
async function nextFolderOrder(db: TreeDb, projectId: number, parentId: number | null): Promise<number> {
  const row = await db
    .selectFrom('folder')
    .select(sql<number>`coalesce(max("order") + 1, 0)::int`.as('next'))
    .where('project_id', '=', projectId)
    .where((eb) => (parentId === null ? eb('parent_id', 'is', null) : eb('parent_id', '=', parentId)))
    .executeTakeFirstOrThrow();
  return row.next;
}

export interface CreateFolderInput {
  projectId: number;
  /** `null`: a top folder of the project. */
  parentId: number | null;
  name: string;
  createdById: number | null;
}

export async function createFolder(db: TreeDb, input: CreateFolderInput): Promise<FolderRecord> {
  const { projectId, parentId, name } = input;
  await lockProjectTree(db, projectId);
  if (parentId !== null) {
    const parent = await liveFolderOfProject(db, parentId, projectId);
    if (parent.depth + 1 > FOLDER_MAX_DEPTH) throw treeTooDeep();
  }
  if (await folderNameTaken(db, projectId, parentId, name)) throw nameTaken(name);
  const order = await nextFolderOrder(db, projectId, parentId);
  const { id } = await db
    .insertInto('folder')
    .values({
      project_id: projectId,
      parent_id: parentId,
      name,
      order,
      created_by_id: input.createdById,
      updated_at: sql<Date>`now()`,
      deleted_at: null,
      deleted_batch_id: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const created = await readFolder(db, id);
  if (created === undefined) throw folderNotFound();
  return folderRecord(created);
}

export interface FolderRenamed {
  folder: FolderRecord;
  previousName: string;
  /** False when the name was already this one: nothing was written. */
  changed: boolean;
}

export async function renameFolder(db: TreeDb, id: number, name: string): Promise<FolderRenamed> {
  const state = await lockedFolder(db, id);
  if (state.deletedAt !== null) throw folderNotFound();
  if (state.name === name) return { folder: folderRecord(state), previousName: name, changed: false };
  // A change of case only (`shot` → `Shot`) is allowed: the folder does not collide with itself.
  if (await folderNameTaken(db, state.projectId, state.parentId, name, id)) throw nameTaken(name);
  await db
    .updateTable('folder')
    .set({ name, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute();
  const renamed = await readFolder(db, id);
  if (renamed === undefined) throw folderNotFound();
  return { folder: folderRecord(renamed), previousName: state.name, changed: true };
}

export interface FolderMoved {
  folder: FolderRecord;
  previousParentId: number | null;
  /** False when the folder already sat under this parent: nothing was written. */
  changed: boolean;
}

/** Levels from the folder down to its deepest descendant, the folder included (1 for a leaf). */
async function subtreeHeight(db: TreeDb, folder: FolderState): Promise<number> {
  const row = await db
    .selectFrom('folder')
    .select(sql<number>`max(nlevel(path))::int`.as('deepest'))
    .where(sql<boolean>`path <@ ${folder.path}::ltree`)
    .executeTakeFirstOrThrow();
  return row.deepest - folder.depth + 1;
}

/**
 * Moves a folder, with its whole subtree, under another folder of the same project (or to the top
 * level). The subtree's paths are rewritten by the trigger, in one statement.
 */
export async function moveFolder(db: TreeDb, id: number, parentId: number | null): Promise<FolderMoved> {
  const state = await lockedFolder(db, id);
  if (state.deletedAt !== null) throw folderNotFound();
  if (state.parentId === parentId) {
    return { folder: folderRecord(state), previousParentId: parentId, changed: false };
  }
  let parentDepth = 0;
  if (parentId !== null) {
    const parent = await liveFolderOfProject(db, parentId, state.projectId);
    const intoItself = parent.id === id || `${parent.path}.`.startsWith(`${state.path}.`);
    if (intoItself) {
      throw new OperationError(
        409,
        'MOVE_INTO_SUBTREE',
        'A folder cannot move into itself or its subfolders',
      );
    }
    parentDepth = parent.depth;
  }
  if (parentDepth + (await subtreeHeight(db, state)) > FOLDER_MAX_DEPTH) throw treeTooDeep();
  if (await folderNameTaken(db, state.projectId, parentId, state.name, id)) throw nameTaken(state.name);
  const order = await nextFolderOrder(db, state.projectId, parentId);
  await db
    .updateTable('folder')
    .set({ parent_id: parentId, order, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute();
  const moved = await readFolder(db, id);
  if (moved === undefined) throw folderNotFound();
  return { folder: folderRecord(moved), previousParentId: state.parentId, changed: true };
}

/**
 * Trashes a folder and everything live under it (folders, media, versions) with one batch id.
 * Rows already in the trash keep their own batch, so restoring this one never revives them.
 */
export async function trashFolder(db: TreeDb, id: number): Promise<{ folder: FolderRecord } & TreeBatch> {
  const state = await lockedFolder(db, id);
  if (state.deletedAt !== null) throw folderNotFound();
  const batchId = randomUUID();
  const folders = await db
    .updateTable('folder')
    .set({ deleted_at: sql`now()`, deleted_batch_id: batchId, updated_at: sql`now()` })
    .where(sql<boolean>`path <@ ${state.path}::ltree`)
    .where('deleted_at', 'is', null)
    .returning('id')
    .execute();
  const folderIds = folders.map((row) => row.id);
  const media = await db
    .updateTable('media')
    .set({ deleted_at: sql`now()`, deleted_batch_id: batchId, updated_at: sql`now()` })
    .where('folder_id', 'in', folderIds)
    .where('deleted_at', 'is', null)
    .returning('id')
    .execute();
  const mediaIds = media.map((row) => row.id);
  const versionIds = await trashVersions(db, mediaIds, batchId);
  const trashed = await readFolder(db, id);
  if (trashed === undefined) throw folderNotFound();
  return { folder: folderRecord(trashed), batchId, folderIds, mediaIds, versionIds };
}

/** Trashes the live versions of the given media with the batch. */
export async function trashVersions(
  db: TreeDb,
  mediaIds: readonly number[],
  batchId: string,
): Promise<number[]> {
  if (mediaIds.length === 0) return [];
  const rows = await db
    .updateTable('Version')
    .set({ deletedAt: sql`now()`, deleted_batch_id: batchId, updatedAt: sql`now()` })
    .where('media_id', 'in', mediaIds)
    .where('deletedAt', 'is', null)
    .returning('id')
    .execute();
  return rows.map((row) => row.id);
}

/** Restores the versions of the given media that were trashed with the batch. */
export async function restoreVersions(
  db: TreeDb,
  mediaIds: readonly number[],
  batchId: string,
): Promise<number[]> {
  if (mediaIds.length === 0) return [];
  const rows = await db
    .updateTable('Version')
    .set({ deletedAt: null, deleted_batch_id: null, updatedAt: sql`now()` })
    .where('media_id', 'in', mediaIds)
    .where('deleted_batch_id', '=', batchId)
    .returning('id')
    .execute();
  return rows.map((row) => row.id);
}

/**
 * Restores a trashed folder with what was trashed together with it (its batch, inside its subtree),
 * and its trashed ancestors alone: a restored folder needs a live path.
 */
export async function restoreFolder(db: TreeDb, id: number): Promise<{ folder: FolderRecord } & TreeBatch> {
  const state = await lockedFolder(db, id);
  if (state.deletedAt === null) throw notTrashed();
  const ancestors = await trashedAncestors(db, state.path);
  await assertAncestorsRestorable(db, ancestors);
  // Once its ancestors are back, the folder's own parent is live: its name must still be free there.
  if (await folderNameTaken(db, state.projectId, state.parentId, state.name, id)) throw nameTaken(state.name);
  const ancestorIds = await restoreAncestors(db, ancestors);
  // A row trashed before batches existed has none: it comes back alone.
  const batchId = state.deletedBatchId ?? randomUUID();
  const folders = await db
    .updateTable('folder')
    .set({ deleted_at: null, deleted_batch_id: null, updated_at: sql`now()` })
    .where((eb) =>
      state.deletedBatchId === null
        ? eb('id', '=', id)
        : eb.and([sql<boolean>`path <@ ${state.path}::ltree`, eb('deleted_batch_id', '=', batchId)]),
    )
    .returning('id')
    .execute();
  const folderIds = folders.map((row) => row.id);
  const media = await db
    .updateTable('media')
    .set({ deleted_at: null, deleted_batch_id: null, updated_at: sql`now()` })
    .where('folder_id', 'in', folderIds)
    .where('deleted_batch_id', '=', batchId)
    .returning('id')
    .execute();
  const mediaIds = media.map((row) => row.id);
  const versionIds = await restoreVersions(db, mediaIds, batchId);
  const restored = await readFolder(db, id);
  if (restored === undefined) throw folderNotFound();
  return {
    folder: folderRecord(restored),
    batchId,
    folderIds: [...ancestorIds, ...folderIds],
    mediaIds,
    versionIds,
  };
}
