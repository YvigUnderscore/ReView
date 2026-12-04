// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readEvents } from '@review/core-server';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import { eventLogTransaction } from '../operations/host.js';
import { listStatuses } from '../services/ReviewDecisionService.js';
import { buildRbacFixture, type RbacFixture } from './rbacFixture.js';

/**
 * The phase 2a pilot end to end: `POST /api/versions/:id/decision` served by the operation registry
 * (`version.setStatus`) instead of its Express route. Same answers as V2 (status, body, refusals),
 * plus the event in the log, written in the decision's transaction, and V2's side effects after it.
 */

const app = await createApp({ rateLimit: false });
const transaction = eventLogTransaction(prisma);

/** The `version.statusChanged` events naming a decision. */
const eventsOfDecision = (decisionId: number) =>
  transaction(async (db) =>
    (await readEvents(db, 0n, 100_000)).filter(
      (event) =>
        event.type === 'version.statusChanged' &&
        (event.payload as { decisionId?: number }).decisionId === decisionId,
    ),
  );

describe('version.setStatus — POST /api/versions/:id/decision', () => {
  let fixture: RbacFixture;
  let approved: { id: number; name: string };

  beforeAll(async () => {
    fixture = await buildRbacFixture(app);
    const statuses = await listStatuses();
    const found = statuses.find((status) => status.isApproval);
    if (found === undefined) throw new Error('no approval status');
    approved = found;
  });

  const decide = (actor: keyof RbacFixture['tokens'], versionId: number, body: object) =>
    request(app)
      .post(`/api/versions/${String(versionId)}/decision`)
      .set({ Authorization: `Bearer ${fixture.tokens[actor]}` })
      .send(body);

  it('records the decision, moves the current status, and logs the event with its actor', async () => {
    const response = await decide('supervisor', fixture.versionB, { statusId: approved.id, comment: 'ok' });
    expect(response.status).toBe(201);
    const decision = response.body.decision as { id: number; status: { name: string }; author: unknown };
    expect(decision).toMatchObject({
      versionId: fixture.versionB,
      statusId: approved.id,
      comment: 'ok',
      authorId: fixture.userIds.supervisor,
      status: { id: approved.id, name: approved.name },
      author: { id: fixture.userIds.supervisor },
    });
    expect(typeof (response.body.decision as { createdAt: unknown }).createdAt).toBe('string');

    const version = await prisma.version.findUniqueOrThrow({ where: { id: fixture.versionB } });
    expect(version.reviewStatusId).toBe(approved.id);

    const events = await eventsOfDecision(decision.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      operationId: 'version.setStatus',
      actorUserId: fixture.userIds.supervisor,
      payload: {
        versionId: fixture.versionB,
        projectId: fixture.projectB,
        statusId: approved.id,
        status: approved.name,
        isApproval: true,
        comment: 'ok',
      },
    });

    // V2's side effects run after the commit: the audit line is one of them.
    await expect
      .poll(() =>
        prisma.auditLog.count({
          where: { action: 'VERSION_DECISION', entityType: 'Version', entityId: fixture.versionB },
        }),
      )
      .toBeGreaterThan(0);
  });

  it('refuses as V2 did: not a member, a member who does not supervise, a client, no one', async () => {
    const body = { statusId: approved.id };
    const notMember = await decide('artist', fixture.versionB, body);
    expect(notMember.status).toBe(403);
    expect(notMember.body).toMatchObject({ error: 'No access to this project' });

    const artistMember = await decide('outsider', fixture.versionB, body);
    expect(artistMember.status).toBe(403);
    expect(artistMember.body).toMatchObject({ error: 'Managing the project is reserved to supervisors' });

    expect((await decide('client', fixture.versionB, body)).status).toBe(403);
    const anonymous = await request(app)
      .post(`/api/versions/${String(fixture.versionB)}/decision`)
      .send(body);
    expect(anonymous.status).toBe(401);
  });

  it('answers 404 for a missing version, 400 for an unknown status or a bad body, and writes nothing', async () => {
    const before = await prisma.reviewDecision.count({ where: { versionId: fixture.versionB } });

    const missing = await decide('supervisor', 99_999_999, { statusId: approved.id });
    expect(missing.status).toBe(404);
    // V2's `notFound('Version not found')`: an explicit message carries no fallback code.
    expect(missing.body).toEqual({ error: 'Version not found' });

    const unknownStatus = await decide('supervisor', fixture.versionB, { statusId: 99_999_999 });
    expect(unknownStatus.status).toBe(400);
    expect(unknownStatus.body).toMatchObject({ error: 'Unknown review status' });

    const badBody = await decide('supervisor', fixture.versionB, { statusId: 'approved' });
    expect(badBody.status).toBe(400);
    expect(badBody.body).toMatchObject({ details: { statusId: expect.any(Array) as unknown } });

    expect(await prisma.reviewDecision.count({ where: { versionId: fixture.versionB } })).toBe(before);
  });
});
