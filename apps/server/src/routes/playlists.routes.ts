// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router } from 'express';
import { z } from 'zod';
import { Role } from '../generated/prisma/client.js';
import { authenticate, requireUser } from '../middleware/auth.js';
import { assertProjectAccess, requireRole } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import * as PlaylistService from '../services/PlaylistService.js';
import * as PlaylistCandidateService from '../services/PlaylistCandidateService.js';

const router = Router();
router.use(authenticate);

const idsSchema = z.array(z.number().int().positive()).max(200);
const canWrite = requireRole(Role.ADMIN, Role.SUPERVISOR, Role.ARTIST);

// GET /api/playlists?projectId= — the project's playlists (Phase 33)
router.get(
  '/',
  validate({ query: z.object({ projectId: z.coerce.number().int().positive() }) }),
  async (req, res) => {
    const projectId = Number(req.query.projectId);
    await assertProjectAccess(req, projectId);
    res.json({ playlists: await PlaylistService.listForProject(projectId) });
  },
);

/**
 * GET /api/playlists/candidates?projectId=: catalog of the versions that can be put into a playlist.
 *
 * Declared before `/:id` so that "candidates" is not read as an identifier.
 */
const candidatesQuery = z.object({
  projectId: z.coerce.number().int().positive(),
  q: z.string().trim().max(120).optional(),
  sequenceId: z.union([z.coerce.number().int().positive(), z.literal('none')]).optional(),
  department: z.string().trim().max(40).optional(),
  latestOnly: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(300).optional(),
});
router.get('/candidates', validate({ query: candidatesQuery }), async (req, res) => {
  // Re-read through the schema: under Express 5 the coercion of `validate` does not persist on
  // `req.query` (`limit` would reach Prisma as a string).
  const { projectId, ...query } = candidatesQuery.parse(req.query);
  await assertProjectAccess(req, projectId);
  res.json({ candidates: await PlaylistCandidateService.list(projectId, requireUser(req).id, query) });
});

// POST /api/playlists — creates (initial items from the selected versions and/or media)
router.post(
  '/',
  canWrite,
  validate({
    body: z.object({
      projectId: z.number().int().positive(),
      name: z.string().trim().min(1).max(120),
      versionIds: idsSchema.optional(),
      mediaIds: idsSchema.optional(),
    }),
  }),
  async (req, res) => {
    const { projectId, name, versionIds, mediaIds } = req.body as {
      projectId: number;
      name: string;
      versionIds?: number[];
      mediaIds?: number[];
    };
    await assertProjectAccess(req, projectId);
    const playlist = await PlaylistService.create(requireUser(req), projectId, name, versionIds, mediaIds);
    res.status(201).json({ playlist });
  },
);

// GET /api/playlists/:id — detail (ordered items + first visible media per version)
router.get(
  '/:id',
  validate({ params: z.object({ id: z.coerce.number().int().positive() }) }),
  async (req, res) => {
    const id = Number(req.params.id);
    const owning = await PlaylistService.getOwning(id);
    await assertProjectAccess(req, owning.projectId);
    res.json({ playlist: await PlaylistService.getDetail(requireUser(req), id) });
  },
);

// PATCH /api/playlists/:id — renames and/or reorders (itemIds = new complete order)
router.patch(
  '/:id',
  canWrite,
  validate({
    params: z.object({ id: z.coerce.number().int().positive() }),
    body: z.object({
      name: z.string().trim().min(1).max(120).optional(),
      itemIds: z.array(z.number().int().positive()).max(500).optional(),
    }),
  }),
  async (req, res) => {
    const id = Number(req.params.id);
    const owning = await PlaylistService.getOwning(id);
    await assertProjectAccess(req, owning.projectId);
    const { name, itemIds } = req.body as { name?: string; itemIds?: number[] };
    if (name !== undefined) await PlaylistService.rename(requireUser(req), id, name);
    if (itemIds !== undefined) await PlaylistService.reorder(requireUser(req), id, itemIds);
    res.json({ playlist: await PlaylistService.getDetail(requireUser(req), id) });
  },
);

// POST /api/playlists/:id/items — adds versions/media at the end (deduplicated)
router.post(
  '/:id/items',
  canWrite,
  validate({
    params: z.object({ id: z.coerce.number().int().positive() }),
    body: z
      .object({ versionIds: idsSchema.optional(), mediaIds: idsSchema.optional() })
      .refine((b) => (b.versionIds?.length ?? 0) + (b.mediaIds?.length ?? 0) > 0, {
        message: 'versionIds ou mediaIds requis',
      }),
  }),
  async (req, res) => {
    const id = Number(req.params.id);
    const owning = await PlaylistService.getOwning(id);
    await assertProjectAccess(req, owning.projectId);
    const { versionIds, mediaIds } = req.body as { versionIds?: number[]; mediaIds?: number[] };
    res.json(await PlaylistService.addItems(requireUser(req), id, versionIds, mediaIds));
  },
);

// DELETE /api/playlists/:id/items/:itemId — removes an item
router.delete(
  '/:id/items/:itemId',
  canWrite,
  validate({
    params: z.object({
      id: z.coerce.number().int().positive(),
      itemId: z.coerce.number().int().positive(),
    }),
  }),
  async (req, res) => {
    const id = Number(req.params.id);
    const owning = await PlaylistService.getOwning(id);
    await assertProjectAccess(req, owning.projectId);
    await PlaylistService.removeItem(requireUser(req), id, Number(req.params.itemId));
    res.status(204).end();
  },
);

// DELETE /api/playlists/:id — deletes the playlist (references only, no content)
router.delete(
  '/:id',
  canWrite,
  validate({ params: z.object({ id: z.coerce.number().int().positive() }) }),
  async (req, res) => {
    const id = Number(req.params.id);
    const owning = await PlaylistService.getOwning(id);
    await assertProjectAccess(req, owning.projectId);
    await PlaylistService.remove(requireUser(req), id);
    res.status(204).end();
  },
);

export default router;
