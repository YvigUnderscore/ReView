// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from 'zod';
import type { Role } from '../generated/prisma/client.js';
import { notFound } from '../lib/errors.js';
import { resolveProjectIdForVersion } from '../lib/pipeline.js';
import { decideInTransaction } from '../services/ReviewDecisionService.js';
import { defineCoreOperation } from './core-transaction.js';

/** The review status a decision carries, as stored. */
const reviewStatus = z.object({
  id: z.number(),
  name: z.string(),
  color: z.string(),
  order: z.number(),
  isApproval: z.boolean(),
  isRetake: z.boolean(),
  isDefault: z.boolean(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

/** One row of a version's decision history, with its status and author. */
const reviewDecision = z.object({
  id: z.number(),
  versionId: z.number(),
  statusId: z.number(),
  comment: z.string().nullable(),
  authorId: z.number().nullable(),
  createdAt: z.date(),
  guestName: z.string().nullable(),
  shareLinkId: z.number().nullable(),
  status: reviewStatus,
  author: z.object({ id: z.number(), name: z.string().nullable() }).nullable(),
});

/** The project a version belongs to; V2's 404 for a version that does not exist. */
async function versionProject(versionId: number): Promise<number> {
  const projectId = await resolveProjectIdForVersion(versionId);
  if (!projectId) throw notFound('Version not found');
  return projectId;
}

/**
 * Sets a version's review status: a decision kept in the version's history, by a supervisor of its
 * project (the effective project role, 38.E). The first V2 action served by the operation registry
 * (phase 2a pilot); the integration API's `POST /api/v1/versions/:id/decision` still runs V2's
 * `decide` until the sweep moves it.
 */
export const versionSetStatus = defineCoreOperation({
  id: 'version.setStatus',
  summary: "Set a version's review status, with an optional comment, kept in its decision history",
  input: z.object({
    id: z.coerce.number().int(),
    statusId: z.number().int(),
    comment: z.string().max(2000).optional(),
  }),
  output: z.object({ decision: reviewDecision }),
  scope: 'versions:write',
  access: { kind: 'project', intent: 'manage', project: (input) => versionProject(input.id) },
  flags: { readOnly: false, destructive: false, idempotent: false },
  emits: {
    type: 'version.statusChanged',
    payload: z.object({
      versionId: z.number(),
      projectId: z.number(),
      decisionId: z.number(),
      statusId: z.number(),
      status: z.string(),
      isApproval: z.boolean(),
      isRetake: z.boolean(),
      comment: z.string().nullable(),
    }),
  },
  rest: { method: 'POST', path: '/api/versions/:id/decision', successStatus: 201 },
  handler: async ({ input, caller, tx, emit, afterCommit }) => {
    const projectId = await versionProject(input.id);
    // The caller's role came from the account row (`resolveAuthorization`): it is a `Role`.
    const user = { id: caller.userId, role: caller.role as Role };
    const { decision, status, announce } = await decideInTransaction(
      tx.prisma,
      user,
      projectId,
      input.id,
      input.statusId,
      input.comment,
    );
    emit({
      versionId: input.id,
      projectId,
      decisionId: decision.id,
      statusId: status.id,
      status: status.name,
      isApproval: status.isApproval,
      isRetake: status.isRetake,
      comment: decision.comment,
    });
    afterCommit(announce);
    return { decision };
  },
});
