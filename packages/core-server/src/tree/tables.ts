// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ColumnType, Generated } from 'kysely';

/**
 * The core tree as Kysely sees it: folders › media (version stacks) › versions. Tables from the
 * migration `core_folder_media`, still in `public` until the move to the `core` schema.
 *
 * `folder.path` is an `ltree` written only by database triggers (on insert and on a parent change);
 * it is read as text (`path::text`) and never written from here.
 */
export interface FolderTable {
  id: Generated<number>;
  project_id: number;
  parent_id: number | null;
  path: ColumnType<string, never, never>;
  name: string;
  order: number;
  created_at: Generated<Date>;
  updated_at: Date;
  created_by_id: number | null;
  deleted_at: Date | null;
  deleted_batch_id: string | null;
}

/** `media.project_id` is copied from the folder by a trigger; what a writer passes is replaced. */
export interface MediaTable {
  id: Generated<number>;
  project_id: number;
  folder_id: number;
  name: string;
  order: number;
  head_version_id: number | null;
  created_at: Generated<Date>;
  updated_at: Date;
  deleted_at: Date | null;
  deleted_batch_id: string | null;
}

/** The columns of V2's `Version` the tree reads and trashes (V2 names, camelCase, until 3.0's move). */
export interface VersionTable {
  id: Generated<number>;
  media_id: number | null;
  deletedAt: Date | null;
  deleted_batch_id: string | null;
  updatedAt: Date;
}

export interface TreeDatabase {
  folder: FolderTable;
  media: MediaTable;
  Version: VersionTable;
}
