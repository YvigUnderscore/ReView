// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { OperationError } from '@review/core-server';
import { sql } from 'kysely';
import type { CoreTx } from './core-transaction.js';

/**
 * Until `tracking` leaves the core (phase 4a), the folders and media built from the V2 pipeline
 * (episodes, sequences, shots, assets, their department and root folders, task media, and media
 * holding task or asset versions) follow the V2 rows: the mirror triggers (migration
 * core_pipeline_tree_mirror) write them in the same transaction as each V2 write. The generic
 * folder and media operations refuse them: renaming a shot's folder here
 * would leave `Shot.code` behind. In 4a the refusal becomes `tracking`'s EP13 hooks.
 *
 * Every check covers the whole subtree, trashed rows included, and the trashed folders above the
 * target, which a restore would bring back.
 */

const pipelineManaged = (): OperationError =>
  new OperationError(
    409,
    'PIPELINE_MANAGED',
    'This item belongs to the production tracking: change it from its shot, asset or task',
  );

/** Folders a write on this folder touches: its subtree, and its trashed ancestors. */
const touchedFolders = (folderId: number) => sql`(
  select f.id from folder f, folder target
   where target.id = ${folderId}
     and (f.path <@ target.path or (f.path @> target.path and f.deleted_at is not null))
)`;

/**
 * Do any of the folders, or media inside them, come from the V2 pipeline?
 *
 * A media holding a version with a pipeline parent (`version_parent`: a task's media, or an asset's
 * `main`) is V2's. Since step 6c a version has no other parent than its media, so the tree is
 * exactly what V2 owns.
 */
const managedFolders = (folders: ReturnType<typeof touchedFolders>) => sql<{ managed: boolean }>`
  select (
    exists (select 1 from pipeline_folder_label where folder_id in ${folders})
    or exists (select 1 from "Episode" where folder_id in ${folders})
    or exists (select 1 from "Sequence" where folder_id in ${folders})
    or exists (select 1 from "Shot" where folder_id in ${folders})
    or exists (select 1 from "Asset" where folder_id in ${folders})
    or exists (
      select 1 from media m
       where m.folder_id in ${folders}
         and (exists (select 1 from "Task" t where t.media_id = m.id)
              or exists (select 1 from "Version" v join version_parent p on p.version_id = v.id
                          where v.media_id = m.id and (p.task_id is not null or p.asset_id is not null)))
    )
  ) as managed`;

/** Refuses a write on a folder whose subtree (or trashed ancestry) the V2 pipeline owns. */
export async function assertFolderNotPipeline(tx: CoreTx, folderId: number): Promise<void> {
  const { rows } = await managedFolders(touchedFolders(folderId)).execute(tx.db);
  if (rows[0]?.managed === true) throw pipelineManaged();
}

/** Refuses a write on a media the V2 pipeline owns, or whose restore would revive one of its folders. */
export async function assertMediaNotPipeline(tx: CoreTx, mediaId: number): Promise<void> {
  const { rows } = await sql<{ managed: boolean }>`
    select (
      exists (select 1 from "Task" where media_id = ${mediaId})
      or exists (select 1 from "Version" v join version_parent p on p.version_id = v.id
                  where v.media_id = ${mediaId} and (p.task_id is not null or p.asset_id is not null))
    ) as managed`.execute(tx.db);
  if (rows[0]?.managed === true) throw pipelineManaged();
  // The folder itself and its trashed ancestors: what restoring this media brings back.
  const { rows: ancestry } = await managedFolders(
    sql`(
      select f.id from folder f, media m, folder home
       where m.id = ${mediaId} and home.id = m.folder_id
         and (f.id = home.id and home.deleted_at is not null
              or f.path @> home.path and f.id <> home.id and f.deleted_at is not null)
    )`,
  ).execute(tx.db);
  if (ancestry[0]?.managed === true) throw pipelineManaged();
}
