// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireUser } from '../middleware/auth.js';
import { assertProjectAccess } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import {
  resolveProjectIdForAsset,
  resolveProjectIdForSequence,
  resolveProjectIdForShot,
} from '../lib/pipeline.js';
import type { FolderEntityType } from '../lib/preferenceTargets.js';
import { notFound } from '../lib/errors.js';
import * as EntityVisitService from '../services/EntityVisitService.js';

/**
 * Visit acknowledgement (Phase 50, batch 9): "I opened it, turn off the glow".
 *
 * A visit is strictly personal: it says nothing about the entity, everything about its reader. Access
 * is still checked all the same: marking as visited something one may not read would be meaningless,
 * and the response would confirm the entity's existence along the way.
 *
 * This router is mounted on `/api/visits`, not on `/api`: `router.use(authenticate)` is therefore safe
 * here.
 */

const router = Router();
router.use(authenticate);

/**
 * The types a visit is recorded for: those whose list lights up an unseen card (sequences, shots,
 * assets). Visits of other types were written and never read; they went in phase 2b step 6d.
 */
const PROJECT_OF: Record<FolderEntityType, (id: number) => Promise<number | null>> = {
  SEQUENCE: resolveProjectIdForSequence,
  SHOT: resolveProjectIdForShot,
  ASSET: resolveProjectIdForAsset,
};

const targetTypeSchema = z.enum(['SEQUENCE', 'SHOT', 'ASSET']);

// POST /api/visits: I open this entity: the glow goes out for me alone.
router.post(
  '/',
  validate({
    body: z.object({
      targetType: targetTypeSchema,
      targetId: z.number().int().positive(),
    }),
  }),
  async (req, res) => {
    const { targetType, targetId } = req.body as {
      targetType: z.infer<typeof targetTypeSchema>;
      targetId: number;
    };
    const projectId = await PROJECT_OF[targetType](targetId);
    if (!projectId) throw notFound('Target not found');
    await assertProjectAccess(req, projectId);
    const visitedAt = await EntityVisitService.markVisited(requireUser(req).id, targetType, targetId);
    res.json({ visitedAt: visitedAt.toISOString() });
  },
);

// POST /api/visits/mark-all: "mark everything as read" for a list of a project.
router.post(
  '/mark-all',
  validate({
    body: z.object({
      targetType: targetTypeSchema,
      projectId: z.number().int().positive(),
    }),
  }),
  async (req, res) => {
    const { targetType, projectId } = req.body as {
      targetType: z.infer<typeof targetTypeSchema>;
      projectId: number;
    };
    await assertProjectAccess(req, projectId);
    // The ids come from the database, never from the request body (see the service).
    const ids = await EntityVisitService.visitableIdsOfProject(projectId, targetType);
    res.json({ marked: await EntityVisitService.markManyVisited(requireUser(req).id, targetType, ids) });
  },
);

export default router;
