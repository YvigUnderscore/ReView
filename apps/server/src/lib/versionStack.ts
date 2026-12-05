// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Prisma } from '../generated/prisma/client.js';

/** The pipeline parent a version is written under: a task, or an asset (and its department). */
export type VersionParentInput =
  | { taskId: number; assetId?: null; departmentId?: number | null }
  | { assetId: number; taskId?: null; departmentId?: number | null };

/**
 * The media (version stack) a version written under `parent` belongs to (phase 2b step 6a).
 *
 * Calls the mirror's own SQL functions (migration `core_pipeline_tree_mirror`), so the rule is the
 * trigger's, written once: a task version goes to the task's media; an asset version goes to the
 * asset's `main` media, in its department folder when it has one. `currentMediaId` keeps a version
 * already in a valid `main` media where it is (the trigger's `OLD.media_id`).
 *
 * Run it in the transaction that writes the version: the functions take the project's tree lock,
 * so two versions created at once on one asset share one `main` media.
 */
export async function resolveVersionStack(
  tx: Prisma.TransactionClient,
  parent: VersionParentInput,
  currentMediaId: number | null = null,
): Promise<number> {
  const rows =
    parent.taskId != null
      ? await tx.$queryRaw<{ mediaId: number | null }[]>`
          SELECT coalesce((SELECT t."media_id" FROM "Task" t WHERE t."id" = ${parent.taskId}),
                          pipeline_sync_task(${parent.taskId}::integer)) AS "mediaId"`
      : // No version row exists yet to exclude: 0 matches no id (a NULL would make `id <> p_version` unknown).
        await tx.$queryRaw<{ mediaId: number | null }[]>`
          SELECT pipeline_asset_main_media(${parent.assetId}::integer, ${parent.departmentId ?? null}::integer,
                                           0, ${currentMediaId}::integer) AS "mediaId"`;
  const mediaId = rows[0]?.mediaId;
  if (mediaId == null) throw new Error(`No version stack for ${JSON.stringify(parent)}`);
  return mediaId;
}

/**
 * The department of the folder holding a version stack (`main` of an asset's department), or null.
 * A version's department is where its media sits: `Version.departmentId` is gone (phase 2b step 6d).
 */
export async function stackDepartmentId(
  tx: Prisma.TransactionClient,
  mediaId: number,
): Promise<number | null> {
  const rows = await tx.$queryRaw<{ departmentId: number | null }[]>`
    SELECT l."department_id" AS "departmentId"
      FROM "media" m
      JOIN "pipeline_folder_label" l ON l."folder_id" = m."folder_id" AND l."kind" = 'DEPARTMENT'
     WHERE m."id" = ${mediaId}`;
  return rows[0]?.departmentId ?? null;
}
