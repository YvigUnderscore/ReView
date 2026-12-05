// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireUser } from '../middleware/auth.js';
import { assertProjectAccess } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import { notFound } from '../lib/errors.js';
import * as FavoriteService from '../services/FavoriteService.js';
import { FAVORITE_ENTITY_TYPES, type FavoriteEntityType } from '../lib/favoriteEntities.js';

const router = Router();
router.use(authenticate);

// GET /api/favorites — the current user's favorites (enriched, re-filtered by project access).
router.get('/', async (req, res) => {
  res.json({ favorites: await FavoriteService.listFavorites(requireUser(req)) });
});

// POST /api/favorites — adds a favorite
router.post(
  '/',
  validate({ body: z.object({ type: z.enum(FAVORITE_ENTITY_TYPES), entityId: z.number().int() }) }),
  async (req, res) => {
    const { type, entityId } = req.body as { type: FavoriteEntityType; entityId: number };
    const projectId = await FavoriteService.projectIdForEntity(type, entityId);
    if (!projectId) throw notFound('Entity not found');
    await assertProjectAccess(req, projectId);
    const favorite = await FavoriteService.addFavorite(requireUser(req).id, type, entityId);
    if (!favorite) throw notFound('Entity not found');
    res.status(201).json({ favorite });
  },
);

// DELETE /api/favorites/:type/:entityId — removes a favorite
router.delete(
  '/:type/:entityId',
  validate({ params: z.object({ type: z.enum(FAVORITE_ENTITY_TYPES), entityId: z.coerce.number().int() }) }),
  async (req, res) => {
    const type = req.params.type as FavoriteEntityType;
    await FavoriteService.removeFavorite(requireUser(req).id, type, Number(req.params.entityId));
    res.status(204).end();
  },
);

export default router;
