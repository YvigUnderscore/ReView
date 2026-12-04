// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { PipelineFolderKind, type Prisma } from '../generated/prisma/client.js';

/**
 * A version's pipeline parent, read through its media and folder (phase 2b step 5).
 *
 * `Version.taskId` / `Version.assetId` are dropped in step 6; reads go through the tree instead:
 * the task is the one whose media holds the version, the asset (for a version made on the asset
 * itself) is the one whose folder holds the media, directly or through a department folder. Same
 * rules as the SQL view `version_parent`, which raw SQL joins.
 */

/** Versions of a task: those in the task's media. */
export const versionsOfTask = (taskId: number): Prisma.VersionWhereInput => ({
  stack: { is: { task: { is: { id: taskId } } } },
});

/** Versions made on an asset itself (its tasks' versions excluded), wherever its `main` media sits. */
export const versionsOfAsset = (assetId: number): Prisma.VersionWhereInput => ({
  stack: {
    is: {
      task: { is: null },
      folder: {
        OR: [
          { asset: { is: { id: assetId } } },
          {
            pipeline: { is: { kind: PipelineFolderKind.DEPARTMENT } },
            parent: { is: { asset: { is: { id: assetId } } } },
          },
        ],
      },
    },
  },
});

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

/** The task or the asset a version hangs off; both null for a version in a free media. */
export const versionParent = <T, A>(row: VersionParentRow<T, A>): { task: T | null; asset: A | null } => {
  const stack = row.stack;
  if (!stack) return { task: null, asset: null };
  if (stack.task) return { task: stack.task, asset: null };
  const { folder } = stack;
  if (folder.asset) return { task: null, asset: folder.asset };
  if (folder.pipeline?.kind === PipelineFolderKind.DEPARTMENT && folder.parent?.asset) {
    return { task: null, asset: folder.parent.asset };
  }
  return { task: null, asset: null };
};
