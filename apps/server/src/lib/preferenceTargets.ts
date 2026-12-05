// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { prisma } from './prisma.js';

/**
 * Targets of the core preference tables (`Watch`, `Favorite`, `EntityVisit`), phase 2b step 6d (D5).
 *
 * The tables store `targetType` as a string: `core.project`, `core.folder`, `core.media`,
 * `core.version`, or `<plugin>.<type>` for a plugin's entity type. Shots, sequences and assets are
 * folders, so their rows point to the folder (`core.folder` + folder id). The web API keeps speaking
 * V2's types (`SHOT` + shot id): this module translates at the storage boundary, both ways, in batch.
 */

export const CORE_PROJECT = 'core.project';
export const CORE_FOLDER = 'core.folder';
export const CORE_VERSION = 'core.version';

/** The V2 entities that are folders in the core tree. */
export type FolderEntityType = 'SEQUENCE' | 'SHOT' | 'ASSET';

/** A V2 target as the web API names it, and the row the core stores for it. */
export interface StoredTarget {
  targetType: string;
  targetId: number;
}

/** Folder id of each entity of one V2 type (entities without a folder are left out). */
export async function folderIdsOf(
  type: FolderEntityType,
  ids: readonly number[],
): Promise<Map<number, number>> {
  if (ids.length === 0) return new Map();
  const where = { id: { in: [...ids] }, folderId: { not: null } };
  const select = { id: true, folderId: true } as const;
  const rows =
    type === 'SHOT'
      ? await prisma.shot.findMany({ where, select })
      : type === 'SEQUENCE'
        ? await prisma.sequence.findMany({ where, select })
        : await prisma.asset.findMany({ where, select });
  return new Map(rows.flatMap((r) => (r.folderId === null ? [] : [[r.id, r.folderId] as const])));
}

/** The stored folder target of one V2 entity, or null when it has no folder (or does not exist). */
export async function folderTargetOf(type: FolderEntityType, id: number): Promise<StoredTarget | null> {
  const folderId = (await folderIdsOf(type, [id])).get(id);
  return folderId === undefined ? null : { targetType: CORE_FOLDER, targetId: folderId };
}

/** The V2 entity each folder is (a sequence, a shot or an asset); other folders are left out. */
export async function entitiesOfFolders(
  folderIds: readonly number[],
): Promise<Map<number, { type: FolderEntityType; id: number }>> {
  const out = new Map<number, { type: FolderEntityType; id: number }>();
  if (folderIds.length === 0) return out;
  const where = { folderId: { in: [...folderIds] } };
  const select = { id: true, folderId: true } as const;
  const [sequences, shots, assets] = await Promise.all([
    prisma.sequence.findMany({ where, select }),
    prisma.shot.findMany({ where, select }),
    prisma.asset.findMany({ where, select }),
  ]);
  const put = (type: FolderEntityType, rows: { id: number; folderId: number | null }[]) => {
    for (const r of rows) if (r.folderId !== null) out.set(r.folderId, { type, id: r.id });
  };
  put('SEQUENCE', sequences);
  put('SHOT', shots);
  put('ASSET', assets);
  return out;
}

/**
 * The folders above a version, its own media's folder included: watching any of them follows the
 * version (a shot's watchers hear about its tasks' versions, an asset's about its own and its tasks').
 */
export async function folderIdsAboveVersion(versionId: number): Promise<number[]> {
  const rows = await prisma.$queryRaw<{ id: number }[]>`
    SELECT a."id" FROM "Version" v
      JOIN "media" m ON m."id" = v."media_id"
      JOIN "folder" f ON f."id" = m."folder_id"
      JOIN "folder" a ON a."path" @> f."path"
     WHERE v."id" = ${versionId}`;
  return rows.map((r) => r.id);
}
