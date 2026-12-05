// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { prisma } from '../lib/prisma.js';
import {
  CORE_FOLDER,
  CORE_VERSION,
  entitiesOfFolders,
  folderIdsAboveVersion,
  folderTargetOf,
  type StoredTarget,
} from '../lib/preferenceTargets.js';
import { type MessageKey, type TParams } from '../i18n/index.js';
import { notify } from './NotificationService.js';

/**
 * Notification follow (32.G): watch/unwatch per shot, asset or version.
 * The followers of a media's whole chain (version + the folders above it: its shot, its asset) are
 * notified of root comments, publications and review decisions.
 *
 * Stored on core targets (phase 2b step 6d, D5): a shot or an asset is its folder (`core.folder`),
 * a version is `core.version`. The web API keeps V2's types; they are translated here.
 */

/** What the web API names a watch target. */
export type WatchTargetType = 'SHOT' | 'ASSET' | 'VERSION';
export const WATCH_TARGET_TYPES = ['SHOT', 'ASSET', 'VERSION'] as const satisfies readonly WatchTargetType[];

/** The stored target of a V2 one, or null when the shot or asset has no folder (does not exist). */
async function storedTarget(targetType: WatchTargetType, targetId: number): Promise<StoredTarget | null> {
  return targetType === 'VERSION'
    ? { targetType: CORE_VERSION, targetId }
    : folderTargetOf(targetType, targetId);
}

/** All of the user's follows, as the web API names them (serves the menu state on the front end). */
export async function listForUser(
  userId: number,
): Promise<{ targetType: WatchTargetType; targetId: number }[]> {
  const rows = await prisma.watch.findMany({
    where: { userId },
    select: { targetType: true, targetId: true },
    orderBy: { id: 'asc' },
  });
  const folders = await entitiesOfFolders(
    rows.filter((r) => r.targetType === CORE_FOLDER).map((r) => r.targetId),
  );
  return rows.flatMap<{ targetType: WatchTargetType; targetId: number }>((r) => {
    if (r.targetType === CORE_VERSION) return [{ targetType: 'VERSION' as const, targetId: r.targetId }];
    const entity = r.targetType === CORE_FOLDER ? folders.get(r.targetId) : undefined;
    return entity && entity.type !== 'SEQUENCE' ? [{ targetType: entity.type, targetId: entity.id }] : [];
  });
}

/** Enables/disables a follow (idempotent). */
export async function setWatch(
  userId: number,
  targetType: WatchTargetType,
  targetId: number,
  watching: boolean,
): Promise<boolean> {
  const target = await storedTarget(targetType, targetId);
  if (!target) return false;
  if (watching) {
    await prisma.watch.upsert({
      where: { userId_targetType_targetId: { userId, ...target } },
      update: {},
      create: { userId, ...target },
    });
  } else {
    await prisma.watch.deleteMany({ where: { userId, ...target } });
  }
  return watching;
}

/** Ids of the followers (deduplicated) of a version and of every folder above it. */
async function watchersOfVersion(versionId: number): Promise<number[]> {
  const folderIds = await folderIdsAboveVersion(versionId);
  const rows = await prisma.watch.findMany({
    where: {
      OR: [
        { targetType: CORE_VERSION, targetId: versionId },
        ...(folderIds.length > 0 ? [{ targetType: CORE_FOLDER, targetId: { in: folderIds } }] : []),
      ],
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
}

/** The version a media file belongs to, or null when the file is unknown. */
async function versionOfMedia(mediaObjectId: number): Promise<number | null> {
  const media = await prisma.mediaFile.findUnique({
    where: { id: mediaObjectId },
    select: { versionId: true },
  });
  return media?.versionId ?? null;
}

/**
 * Notifies the followers of a media's or a version's chain (type WATCH,
 * referenceId = media navigable to the review). `exclude` = actors and
 * users already notified another way (mention, decision...).
 */
export async function notifyWatchers(opts: {
  mediaObjectId?: number;
  versionId?: number;
  projectId: number;
  /** Translatable key and its parameters (D2): never a ready-made sentence. */
  messageKey: MessageKey;
  params?: TParams;
  referenceId?: number | null;
  exclude?: number[];
}): Promise<number[]> {
  const versionId = opts.mediaObjectId ? await versionOfMedia(opts.mediaObjectId) : (opts.versionId ?? null);
  const excluded = new Set(opts.exclude ?? []);
  const ids =
    versionId === null ? [] : (await watchersOfVersion(versionId)).filter((id) => !excluded.has(id));
  await Promise.all(
    ids.map((userId) =>
      notify({
        userId,
        kind: 'watch',
        messageKey: opts.messageKey,
        params: opts.params,
        projectId: opts.projectId,
        referenceId: opts.referenceId ?? opts.mediaObjectId ?? null,
      }),
    ),
  );
  return ids;
}
