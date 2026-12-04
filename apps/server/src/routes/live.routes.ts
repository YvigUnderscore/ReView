// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { assertProjectAccess } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import { listLiveSessions } from '../services/LiveSessionService.js';

const router = Router();
router.use(authenticate);

// GET /api/live/sessions?projectId= — live sessions currently running in the project (LIVE badges:
// review button, version cards). Refreshed client-side on the `live:changed` socket event broadcast to
// the project's room.
router.get(
  '/sessions',
  validate({ query: z.object({ projectId: z.coerce.number().int().positive() }) }),
  async (req, res) => {
    const projectId = Number(req.query.projectId);
    await assertProjectAccess(req, projectId);
    res.json({ sessions: listLiveSessions(projectId) });
  },
);

export default router;
