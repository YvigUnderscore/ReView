// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from 'kysely';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../app.js';
import { generateApiToken } from '../lib/apiTokens.js';
import { prisma } from '../lib/prisma.js';
import { defineCoreOperation } from '../operations/core-transaction.js';
import { buildRbacFixture, type RbacFixture } from './rbacFixture.js';

/**
 * The operation registry end to end, before a real V2 action moves there: a fake operation served by
 * the generated REST surface, through the Fastify shell, with V2's authentication, token scopes and
 * project guard, in one Prisma transaction that Kysely shares.
 */

/** Which transaction each client saw, and whether the handler then failed on purpose. */
const seen: { prismaTxid?: string; kyselyTxid?: string } = {};

const shotProject = async (id: number, tx: { shot: typeof prisma.shot }): Promise<number | null> =>
  (await tx.shot.findUnique({ where: { id }, select: { projectId: true } }))?.projectId ?? null;

const touchShot = defineCoreOperation({
  id: 'testing.touchShot',
  summary: 'Write a note on a shot (integration test only)',
  input: z.object({
    id: z.coerce.number().int().positive(),
    note: z.string().min(1),
    fail: z.boolean().optional(),
  }),
  output: z.object({ id: z.number(), description: z.string() }),
  scope: 'shots:write',
  access: { kind: 'project', intent: 'write', project: (input, tx) => shotProject(input.id, tx.prisma) },
  flags: { readOnly: false, destructive: false, idempotent: true },
  emits: { type: 'testing.shotTouched', payload: z.object({ id: z.number() }) },
  rest: { method: 'POST', path: '/api/v1/testing/shots/:id/touch' },
  handler: async ({ input, tx, emit }) => {
    const shot = await tx.prisma.shot.update({ where: { id: input.id }, data: { description: input.note } });
    // `txid_current()` names the transaction a statement ran in: both clients must report the same.
    const viaPrisma = await tx.prisma.$queryRaw<{ txid: bigint }[]>`select txid_current() as txid`;
    const viaKysely = await sql<{ txid: bigint }>`select txid_current() as txid`.execute(tx.db);
    seen.prismaTxid = String(viaPrisma[0]?.txid);
    seen.kyselyTxid = String(viaKysely.rows[0]?.txid);
    // A Kysely write in the same transaction, undone with the rest when the handler fails.
    await sql`update "Shot" set "description" = ${`${input.note} (kysely)`} where "id" = ${input.id}`.execute(
      tx.db,
    );
    if (input.fail === true) throw new Error('failing on purpose after both writes');
    emit({ id: shot.id });
    return { id: shot.id, description: `${input.note} (kysely)` };
  },
});

const readShot = defineCoreOperation({
  id: 'testing.readShot',
  summary: 'Read a shot outside /api/v1 (integration test only)',
  input: z.object({ id: z.coerce.number().int().positive() }),
  output: z.object({ id: z.number() }),
  scope: 'shots:read',
  access: { kind: 'project', intent: 'read', project: (input, tx) => shotProject(input.id, tx.prisma) },
  flags: { readOnly: true, destructive: false, idempotent: true },
  rest: { method: 'GET', path: '/api/testing/shots/:id' },
  handler: ({ input }) => Promise.resolve({ id: input.id }),
});

const app = await createApp({
  rateLimit: false,
  extraOperations: [touchShot, readShot],
  extraEventTypes: ['testing.shotTouched'],
});
let fixture: RbacFixture;

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** An API token of the fixture's artist, with these scopes, optionally confined to a project. */
async function apiToken(scopes: string[], projectId?: number): Promise<string> {
  const { token, tokenHash } = generateApiToken();
  await prisma.apiToken.create({
    data: {
      userId: fixture.userIds.artist,
      name: 'registry itest',
      tokenHash,
      scopes,
      projectId: projectId ?? null,
    },
  });
  return token;
}

const touch = (shotId: number, token: string, body: object) =>
  request(app)
    .post(`/api/v1/testing/shots/${String(shotId)}/touch`)
    .set(bearer(token))
    .send(body);

beforeAll(async () => {
  fixture = await buildRbacFixture(app);
});

describe('operation registry through the HTTP shell', () => {
  it('runs a member write in one transaction shared by Prisma and Kysely', async () => {
    const r = await touch(fixture.shotA, fixture.tokens.artist, { note: 'first pass' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: fixture.shotA, description: 'first pass (kysely)' });
    expect(seen.kyselyTxid).toBeDefined();
    expect(seen.kyselyTxid).toBe(seen.prismaTxid);
    const stored = await prisma.shot.findUniqueOrThrow({ where: { id: fixture.shotA } });
    expect(stored.description).toBe('first pass (kysely)');
    // The shell's headers are there too: request id echoed, ETag computed.
    expect(r.headers['x-request-id']).toBeTruthy();
    expect(r.headers['etag']).toBeTruthy();
  });

  it('rolls back the Prisma and the Kysely write together when the handler fails', async () => {
    const r = await touch(fixture.shotA, fixture.tokens.artist, { note: 'lost', fail: true });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
    const stored = await prisma.shot.findUniqueOrThrow({ where: { id: fixture.shotA } });
    expect(stored.description).toBe('first pass (kysely)');
  });

  it('refuses without credentials as V2 does', async () => {
    const r = await request(app)
      .post(`/api/v1/testing/shots/${String(fixture.shotA)}/touch`)
      .send({ note: 'x' });
    expect([r.status, r.body.code]).toEqual([401, 'TOKEN_REQUIRED']);
  });

  it('answers field errors for a bad body', async () => {
    const r = await touch(fixture.shotA, fixture.tokens.artist, { note: '' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'VALIDATION_FAILED', details: { note: [expect.any(String)] } });
  });

  it("applies V2's project guard: outsider 403, read-only role 403, missing shot 404, admin through", async () => {
    const outsider = await touch(fixture.shotA, fixture.tokens.outsider, { note: 'x' });
    expect([outsider.status, outsider.body.error]).toEqual([403, 'No access to this project']);
    const client = await touch(fixture.shotA, fixture.tokens.client, { note: 'x' });
    expect([client.status, client.body.code]).toEqual([403, 'ROLE_FORBIDDEN']);
    const missing = await touch(2_000_000_000, fixture.tokens.artist, { note: 'x' });
    expect([missing.status, missing.body.code]).toEqual([404, 'NOT_FOUND']);
    const admin = await touch(fixture.shotB, fixture.tokens.admin, { note: 'by admin' });
    expect(admin.status).toBe(200);
  });

  it('checks API token scopes and project confinement', async () => {
    const readOnly = await apiToken(['shots:read']);
    const refused = await touch(fixture.shotA, readOnly, { note: 'x' });
    // A token without any write scope is stopped by V2's coarse write guard first.
    expect([refused.status, refused.body.code]).toEqual([403, 'SCOPE_WRITE_REQUIRED']);

    const otherWrite = await apiToken(['versions:write']);
    const wrongScope = await touch(fixture.shotA, otherWrite, { note: 'x' });
    expect([wrongScope.status, wrongScope.body.code]).toEqual([403, 'SCOPE_REQUIRED']);

    const confinedElsewhere = await apiToken(['shots:write'], fixture.projectB);
    const outside = await touch(fixture.shotA, confinedElsewhere, { note: 'x' });
    expect([outside.status, outside.body.code]).toEqual([403, 'TOKEN_PROJECT_SCOPE']);

    const confinedHere = await apiToken(['shots:write'], fixture.projectA);
    expect((await touch(fixture.shotA, confinedHere, { note: 'by token' })).status).toBe(200);
  });

  it('keeps API tokens on /api/v1, sessions everywhere', async () => {
    const token = await apiToken(['shots:read']);
    const viaToken = await request(app)
      .get(`/api/testing/shots/${String(fixture.shotA)}`)
      .set(bearer(token));
    expect([viaToken.status, viaToken.body.code]).toEqual([403, 'API_TOKEN_V1_ONLY']);
    const viaSession = await request(app)
      .get(`/api/testing/shots/${String(fixture.shotA)}`)
      .set(bearer(fixture.tokens.artist));
    expect([viaSession.status, viaSession.body]).toEqual([200, { id: fixture.shotA }]);
  });

  it('leaves every other route to Express', async () => {
    const r = await request(app).get('/api/auth/me').set(bearer(fixture.tokens.artist));
    expect(r.status).toBe(200);
  });
});
