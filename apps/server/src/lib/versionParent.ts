// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { PipelineFolderKind, type Prisma } from '../generated/prisma/client.js';
import { prisma } from './prisma.js';

/**
 * A version's pipeline parent, read through its media and folder (phase 2b step 5).
 *
 * `Version.taskId` / `Version.assetId` are dropped in step 6; reads go through the tree instead:
 * the task is the one whose media holds the version, the asset (for a version made on the asset
 * itself) is the one whose folder holds the media, directly or through a department folder. Same
 * rules as the SQL view `version_parent`, which raw SQL joins.
 */

/** Versions whose media is the media of a task matching `task`. */
export const versionTaskIs = (task: Prisma.TaskWhereInput): Prisma.VersionWhereInput => ({
  stack: { is: { task: { is: task } } },
});

/** Versions under an asset matching `asset`: made on the asset itself or on one of its tasks. */
export const versionUnderAssetIs = (asset: Prisma.AssetWhereInput): Prisma.VersionWhereInput => ({
  OR: [versionOwnAssetIs(asset), versionTaskIs({ asset: { is: asset } })],
});

/**
 * Versions in the pipeline under a shot or an asset matching `parent`, through the three ways a
 * version hangs there: a shot's task, an asset's task, the asset itself. `parent` holds the fields
 * shots and assets share (`projectId`, `project`, `deletedAt`, `hiddenAt`).
 */
export const versionUnderShotOrAsset = (
  parent: Prisma.ShotWhereInput & Prisma.AssetWhereInput,
): Prisma.VersionWhereInput => ({
  OR: [
    versionTaskIs({ shot: { is: parent } }),
    versionTaskIs({ asset: { is: parent } }),
    versionOwnAssetIs(parent),
  ],
});

/** Versions of a task: those in the task's media. */
export const versionsOfTask = (taskId: number): Prisma.VersionWhereInput => versionTaskIs({ id: taskId });

/** Versions made on an asset itself (its tasks' versions excluded), wherever its `main` media sits. */
export const versionsOfAsset = (assetId: number): Prisma.VersionWhereInput =>
  versionOwnAssetIs({ id: assetId });

/**
 * Versions made on an asset matching `asset` itself (its tasks' versions excluded), wherever its
 * `main` media sits: in the asset's folder or in a department folder under it.
 */
export function versionOwnAssetIs(asset: Prisma.AssetWhereInput): Prisma.VersionWhereInput {
  return {
    stack: {
      is: {
        task: { is: null },
        folder: {
          OR: [
            { asset: { is: asset } },
            {
              pipeline: { is: { kind: PipelineFolderKind.DEPARTMENT } },
              parent: { is: { asset: { is: asset } } },
            },
          ],
        },
      },
    },
  };
}

/** Tasks having at least one version matching `version` (in the task's media). */
export const taskHasVersion = (version: Prisma.VersionWhereInput): Prisma.TaskWhereInput => ({
  media: { is: { versions: { some: version } } },
});

/** Assets having at least one version of their own (not a task's) matching `version`. */
export const assetHasOwnVersion = (version: Prisma.VersionWhereInput): Prisma.AssetWhereInput => {
  const media: Prisma.MediaListRelationFilter = { some: { task: { is: null }, versions: { some: version } } };
  return {
    folder: {
      is: {
        OR: [
          { media },
          { children: { some: { pipeline: { is: { kind: PipelineFolderKind.DEPARTMENT } }, media } } },
        ],
      },
    },
  };
};

/**
 * The `select` that reaches a version's parent, with what the caller reads of the task and of the
 * asset. Spread it into a version select; read the result with {@link versionParent}.
 */
export const versionParentSelect = <T extends Prisma.TaskSelect, A extends Prisma.AssetSelect>(
  task: T,
  asset: A,
) =>
  ({
    stack: {
      select: {
        task: { select: task },
        folder: {
          select: {
            asset: { select: asset },
            pipeline: { select: { kind: true } },
            parent: { select: { asset: { select: asset } } },
          },
        },
      },
    },
  }) as const;

/** What {@link versionParentSelect} returns, for any task and asset shape. */
export interface VersionParentRow<T, A> {
  stack: {
    task: T | null;
    folder: {
      asset: A | null;
      pipeline: { kind: PipelineFolderKind } | null;
      parent: { asset: A | null } | null;
    };
  } | null;
}

/** The task or the asset a version hangs off; both null for a version in a free media, or no version. */
export const versionParent = <T, A>(
  row: VersionParentRow<T, A> | null | undefined,
): { task: T | null; asset: A | null } => {
  const stack = row?.stack;
  if (!stack) return { task: null, asset: null };
  if (stack.task) return { task: stack.task, asset: null };
  const { folder } = stack;
  if (folder.asset) return { task: null, asset: folder.asset };
  if (folder.pipeline?.kind === PipelineFolderKind.DEPARTMENT && folder.parent?.asset) {
    return { task: null, asset: folder.parent.asset };
  }
  return { task: null, asset: null };
};

/** The ids of a version's task and asset (V2's `taskId` / `assetId`), read through its media. */
export async function versionParentIds(
  versionId: number,
): Promise<{ taskId: number | null; assetId: number | null }> {
  const row = await prisma.version.findUnique({
    where: { id: versionId },
    select: versionParentSelect({ id: true }, { id: true }),
  });
  const { task, asset } = versionParent(row);
  return { taskId: task?.id ?? null, assetId: asset?.id ?? null };
}
