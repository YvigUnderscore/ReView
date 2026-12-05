// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Role } from '../generated/prisma/client.js';
import { prisma } from '../lib/prisma.js';
import {
  resolveProjectIdForAsset,
  resolveProjectIdForSequence,
  resolveProjectIdForShot,
} from '../lib/pipeline.js';
import {
  resolveFavorites,
  type FavoriteEntityType,
  type FavoriteRow,
  type FavoriteView,
} from '../lib/favoriteEntities.js';
import {
  CORE_FOLDER,
  CORE_PROJECT,
  entitiesOfFolders,
  folderTargetOf,
  type StoredTarget,
} from '../lib/preferenceTargets.js';

/**
 * Sidebar favorites of a user. Access to the entity's project is asserted by the route (it holds the
 * request); this service owns the storage and the enrichment.
 *
 * Stored on core targets (phase 2b step 6d, D5): a project is `core.project`, a sequence, a shot or an
 * asset is its folder (`core.folder`). The web API keeps V2's types; they are translated here.
 */

/** Project containing a favoritable entity, or `null` when the entity does not exist. */
export async function projectIdForEntity(type: FavoriteEntityType, entityId: number): Promise<number | null> {
  switch (type) {
    case 'PROJECT':
      return entityId;
    case 'SEQUENCE':
      return resolveProjectIdForSequence(entityId);
    case 'SHOT':
      return resolveProjectIdForShot(entityId);
    case 'ASSET':
      return resolveProjectIdForAsset(entityId);
  }
}

/** The stored target of a V2 favorite, or null when the entity has no folder. */
async function storedTarget(type: FavoriteEntityType, entityId: number): Promise<StoredTarget | null> {
  return type === 'PROJECT'
    ? { targetType: CORE_PROJECT, targetId: entityId }
    : folderTargetOf(type, entityId);
}

/** Stored rows read back as V2 favorites; a folder that is no longer an entity is left out. */
async function asFavoriteRows(
  rows: { id: number; targetType: string; targetId: number }[],
): Promise<FavoriteRow[]> {
  const folders = await entitiesOfFolders(
    rows.filter((r) => r.targetType === CORE_FOLDER).map((r) => r.targetId),
  );
  return rows.flatMap<FavoriteRow>((r) => {
    if (r.targetType === CORE_PROJECT) return [{ id: r.id, type: 'PROJECT' as const, entityId: r.targetId }];
    const entity = r.targetType === CORE_FOLDER ? folders.get(r.targetId) : undefined;
    return entity ? [{ id: r.id, type: entity.type, entityId: entity.id }] : [];
  });
}

/**
 * The user's favorites, newest first, enriched — and filtered by current project access: a favorite is
 * not an acquired right, the sidebar must not keep naming the shots of a film one has left.
 */
export async function listFavorites(user: { id: number; role: Role }): Promise<FavoriteView[]> {
  const favorites = await prisma.favorite.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
    select: { id: true, targetType: true, targetId: true },
  });
  return resolveFavorites(user.id, user.role, await asFavoriteRows(favorites));
}

/** Adds a favorite (idempotent); null when the entity has no folder. Answered with V2's names. */
export async function addFavorite(userId: number, type: FavoriteEntityType, entityId: number) {
  const target = await storedTarget(type, entityId);
  if (!target) return null;
  const row = await prisma.favorite.upsert({
    where: { userId_targetType_targetId: { userId, ...target } },
    update: {},
    create: { userId, ...target },
  });
  return { id: row.id, userId: row.userId, type, entityId, createdAt: row.createdAt };
}

/** Removes a favorite (idempotent: no error when it was not there). */
export async function removeFavorite(
  userId: number,
  type: FavoriteEntityType,
  entityId: number,
): Promise<void> {
  const target = await storedTarget(type, entityId);
  if (target) await prisma.favorite.deleteMany({ where: { userId, ...target } });
}
