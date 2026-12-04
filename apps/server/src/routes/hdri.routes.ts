// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router } from 'express';
import { z } from 'zod';
import { Role } from '../generated/prisma/client.js';
import { authenticate, requireUser } from '../middleware/auth.js';
import { requireRole } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import * as HdriService from '../services/HdriService.js';
import { HDRI_FORMATS } from '../services/HdriService.js';
import { logAudit } from '../services/AuditService.js';

/**
 * HDRI library (Phase 15 V4). Read access for any authenticated user (the 3D viewer needs it); writes
 * reserved to ADMIN. Mounted on `/api/studio/hdris`.
 */
const router = Router();
router.use(authenticate);

const formatSchema = z.enum(HDRI_FORMATS);

// GET /api/studio/hdris — list and presigned URLs
router.get('/', async (_req, res) => {
  res.json({ hdris: await HdriService.listWithUrls() });
});

// POST /api/studio/hdris/presign — upload URL (admin)
router.post(
  '/presign',
  requireRole(Role.ADMIN),
  validate({ body: z.object({ format: formatSchema }) }),
  async (req, res) => {
    const { format } = req.body as { format: HdriService.HdriFormat };
    res.json(await HdriService.presignUpload(format));
  },
);

// POST /api/studio/hdris — finalizes the addition (admin)
router.post(
  '/',
  requireRole(Role.ADMIN),
  validate({
    body: z.object({
      name: z.string().min(1).max(120),
      storageKey: z.string().min(1).max(300),
      format: formatSchema,
    }),
  }),
  async (req, res) => {
    const { name, storageKey, format } = req.body as {
      name: string;
      storageKey: string;
      format: HdriService.HdriFormat;
    };
    const entry = await HdriService.add(name, storageKey, format);
    logAudit({
      userId: requireUser(req).id,
      action: 'HDRI_ADD',
      entityType: 'Setting',
      metadata: { id: entry.id },
    });
    res.status(201).json({ hdri: entry });
  },
);

// DELETE /api/studio/hdris/:id — deletes (admin)
router.delete(
  '/:id',
  requireRole(Role.ADMIN),
  validate({ params: z.object({ id: z.string().uuid() }) }),
  async (req, res) => {
    const id = req.params.id as string;
    await HdriService.remove(id);
    logAudit({ userId: requireUser(req).id, action: 'HDRI_DELETE', entityType: 'Setting', metadata: { id } });
    res.status(204).end();
  },
);

export default router;
