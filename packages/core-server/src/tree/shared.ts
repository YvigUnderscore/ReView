// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { type Kysely, sql } from 'kysely';
import { OperationError } from '../operations/errors.js';
import type { TreeDatabase } from './tables.js';

export type TreeDb = Kysely<TreeDatabase>;

/**
 * First key of the transaction-level advisory lock every tree write takes, the project id being the
 * second: writes to one project's tree run one after another, so a check made under the lock (a
 * free name, a move outside the folder's own subtree) still holds at commit. Two moves crossing
 * each other (A into B, B into A) would otherwise each pass on its own snapshot and make a cycle.
 * The folder move trigger takes the same lock for writers that skip this module; the migration
 * `core_folder_tree_lock` copies the value (a test compares them).
 */
export const FOLDER_TREE_LOCK_KEY = 1953654117;

/** Serialises the tree writes of one project until the transaction ends. */
export async function lockProjectTree(db: TreeDb, projectId: number): Promise<void> {
  await sql`select 1 from pg_advisory_xact_lock(${FOLDER_TREE_LOCK_KEY}::int, ${projectId}::int)`.execute(db);
}

/** A folder as the operations answer it. */
export interface FolderRecord {
  id: number;
  projectId: number;
  parentId: number | null;
  /** Ids from the top folder down, dot separated (`12.45.78`). */
  path: string;
  name: string;
  order: number;
  createdById: number | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

/** A media (version stack) as the operations answer it. */
export interface MediaRecord {
  id: number;
  projectId: number;
  folderId: number;
  name: string;
  order: number;
  headVersionId: number | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

/** What a trash or a restore changed, by table; one batch id ties the rows trashed together. */
export interface TreeBatch {
  batchId: string;
  folderIds: number[];
  mediaIds: number[];
  versionIds: number[];
}

/** A folder row as read here, with its depth and its trash batch. */
export interface FolderState extends FolderRecord {
  depth: number;
  deletedBatchId: string | null;
}

export async function readFolder(db: TreeDb, id: number): Promise<FolderState | undefined> {
  const row = await db
    .selectFrom('folder')
    .select([
      'id',
      'project_id',
      'parent_id',
      'name',
      'order',
      'created_by_id',
      'created_at',
      'updated_at',
      'deleted_at',
      'deleted_batch_id',
      sql<string>`path::text`.as('path'),
      sql<number>`nlevel(path)::int`.as('depth'),
    ])
    .where('id', '=', id)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  return {
    id: row.id,
    projectId: row.project_id,
    parentId: row.parent_id,
    path: row.path,
    name: row.name,
    order: row.order,
    createdById: row.created_by_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    depth: row.depth,
    deletedBatchId: row.deleted_batch_id,
  };
}

/** The record an operation answers: the state without the bookkeeping columns. */
export function folderRecord(state: FolderState): FolderRecord {
  const { id, projectId, parentId, path, name, order, createdById, createdAt, updatedAt, deletedAt } = state;
  return { id, projectId, parentId, path, name, order, createdById, createdAt, updatedAt, deletedAt };
}

/** A media row as read here, with its trash batch. */
export interface MediaState extends MediaRecord {
  deletedBatchId: string | null;
}

export async function readMedia(db: TreeDb, id: number): Promise<MediaState | undefined> {
  const row = await db.selectFrom('media').selectAll().where('id', '=', id).executeTakeFirst();
  if (row === undefined) return undefined;
  return {
    id: row.id,
    projectId: row.project_id,
    folderId: row.folder_id,
    name: row.name,
    order: row.order,
    headVersionId: row.head_version_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    deletedBatchId: row.deleted_batch_id,
  };
}

export function mediaRecord(state: MediaState): MediaRecord {
  const { id, projectId, folderId, name, order, headVersionId, createdAt, updatedAt, deletedAt } = state;
  return { id, projectId, folderId, name, order, headVersionId, createdAt, updatedAt, deletedAt };
}

/** The project a folder belongs to, trashed or not; `null` when there is no such folder. */
export async function folderProjectId(db: TreeDb, id: number): Promise<number | null> {
  const row = await db.selectFrom('folder').select('project_id').where('id', '=', id).executeTakeFirst();
  return row?.project_id ?? null;
}

/** The project a media belongs to, trashed or not; `null` when there is no such media. */
export async function mediaProjectId(db: TreeDb, id: number): Promise<number | null> {
  const row = await db.selectFrom('media').select('project_id').where('id', '=', id).executeTakeFirst();
  return row?.project_id ?? null;
}

/**
 * Trashed folders above a folder (itself excluded), top first. Restoring something below them
 * brings them back too: a live row needs a live path.
 */
export async function trashedAncestors(db: TreeDb, path: string): Promise<FolderState[]> {
  const rows = await db
    .selectFrom('folder')
    .select('id')
    .where(sql<boolean>`path @> ${path}::ltree`)
    .where(sql<boolean>`path <> ${path}::ltree`)
    .where('deleted_at', 'is not', null)
    .orderBy(sql`nlevel(path)`)
    .execute();
  const states: FolderState[] = [];
  for (const { id } of rows) {
    const state = await readFolder(db, id);
    if (state !== undefined) states.push(state);
  }
  return states;
}

/** Is `name` taken by a live folder under `parentId` (`null`: the project's top level)? */
export async function folderNameTaken(
  db: TreeDb,
  projectId: number,
  parentId: number | null,
  name: string,
  exceptId?: number,
): Promise<boolean> {
  const row = await db
    .selectFrom('folder')
    .select('id')
    .where('project_id', '=', projectId)
    .where((eb) => (parentId === null ? eb('parent_id', 'is', null) : eb('parent_id', '=', parentId)))
    .where('deleted_at', 'is', null)
    .where(sql<boolean>`lower(name) = lower(${name})`)
    .$if(exceptId !== undefined, (qb) => qb.where('id', '<>', exceptId ?? 0))
    .executeTakeFirst();
  return row !== undefined;
}

/** Is `name` taken by a live media of the folder? */
export async function mediaNameTaken(
  db: TreeDb,
  folderId: number,
  name: string,
  exceptId?: number,
): Promise<boolean> {
  const row = await db
    .selectFrom('media')
    .select('id')
    .where('folder_id', '=', folderId)
    .where('deleted_at', 'is', null)
    .where(sql<boolean>`lower(name) = lower(${name})`)
    .$if(exceptId !== undefined, (qb) => qb.where('id', '<>', exceptId ?? 0))
    .executeTakeFirst();
  return row !== undefined;
}

/** Restoring the trashed ancestors of a row must not collide with what took their names since. */
export async function assertAncestorsRestorable(
  db: TreeDb,
  ancestors: readonly FolderState[],
): Promise<void> {
  for (const ancestor of ancestors) {
    if (await folderNameTaken(db, ancestor.projectId, ancestor.parentId, ancestor.name, ancestor.id)) {
      throw nameTaken(ancestor.name);
    }
  }
}

/** Brings trashed ancestors back, alone: what was trashed with them stays in the trash. */
export async function restoreAncestors(db: TreeDb, ancestors: readonly FolderState[]): Promise<number[]> {
  if (ancestors.length === 0) return [];
  const rows = await db
    .updateTable('folder')
    .set({ deleted_at: null, deleted_batch_id: null, updated_at: sql`now()` })
    .where(
      'id',
      'in',
      ancestors.map((ancestor) => ancestor.id),
    )
    .returning('id')
    .execute();
  return rows.map((row) => row.id);
}

export const folderNotFound = (): OperationError => new OperationError(404, 'NOT_FOUND', 'Folder not found');
export const mediaNotFound = (): OperationError => new OperationError(404, 'NOT_FOUND', 'Media not found');

export const nameTaken = (name: string): OperationError =>
  new OperationError(409, 'NAME_TAKEN', `"${name}" already exists here`, { name });

export const notTrashed = (): OperationError =>
  new OperationError(409, 'NOT_TRASHED', 'This item is not in the trash');
