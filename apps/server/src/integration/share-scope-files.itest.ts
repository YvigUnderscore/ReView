// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, describe, expect, it } from 'vitest';
import { PrismaClient, ShareScope } from '../generated/prisma/client.js';
import { shareMediaWhere } from '../services/ClientShareService.js';
import { loadItestDatabaseUrl, snapshotDatabaseUrl } from './itestEnv.js';

/**
 * Phase 2b step 6d (D6): the V2 `MEDIA` share scope, an explicit list of files, is renamed `FILES`.
 * A link written before the migration must expose exactly the files it exposed before: checked on
 * the `pre_share_files` snapshot (rows written in the old shape, migration file run on them, then
 * read back with today's client and today's scope filter).
 */

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATION = path.join(
  SERVER_DIR,
  'prisma/migrations/20261205180000_core_share_scope_files/migration.sql',
);
const SNAPSHOT_URL = snapshotDatabaseUrl(loadItestDatabaseUrl(), 'pre_share_files');
const suffix = String(Date.now());

describe('migration core_share_scope_files', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: SNAPSHOT_URL }) });
  afterAll(() => db.$disconnect());

  /** One id from one row: the old scope name is not in today's client, so writes are SQL. */
  const one = async (query: Promise<{ id: number }[]>) => {
    const [row] = await query;
    if (!row) throw new Error('no row');
    return row.id;
  };

  it('keeps a MEDIA link on the same files under the name FILES', async () => {
    const studio = await one(db.$queryRaw`
      insert into "Studio" (name, slug, "updatedAt") values ('s', ${`s-${suffix}`}, now()) returning id`);
    const project = await one(db.$queryRaw`
      insert into "Project" ("studioId", name, slug, "updatedAt")
      values (${studio}, 'p', ${`p-${suffix}`}, now()) returning id`);
    const shot = await one(db.$queryRaw`
      insert into "Shot" ("projectId", code, name, "updatedAt") values (${project}, 'SH010', 'x', now()) returning id`);
    const task = await one(db.$queryRaw`
      insert into "Task" (name, "shotId", "updatedAt") values ('comp', ${shot}, now()) returning id`);
    const version = await one(db.$queryRaw`
      insert into "Version" (name, media_id, published, "updatedAt")
      select 'V01', t.media_id, true, now() from "Task" t where t.id = ${task} returning id`);
    const file = (name: string) =>
      one(db.$queryRaw`
        insert into "MediaObject" ("versionId", kind, "originalName", "storageKey", "mimeType", status, published)
        values (${version}, 'VIDEO', ${name}, ${`k/${suffix}/${name}`}, 'video/mp4', 'READY', true)
        returning id`);
    const shared = [await file('a.mov'), await file('b.mov')];
    const unshared = await file('c.mov');

    const link = await one(db.$queryRaw`
      insert into "ShareLink" (token, "projectId", scope) values (${`t-${suffix}`}, ${project}, 'MEDIA') returning id`);
    for (const id of shared) {
      await db.$executeRaw`insert into "ShareLinkMedia" ("shareLinkId", "mediaObjectId") values (${link}, ${id})`;
    }

    execFileSync(
      'node',
      [path.join(SERVER_DIR, 'node_modules/prisma/build/index.js'), 'db', 'execute', '--file', MIGRATION],
      {
        cwd: SERVER_DIR,
        env: { ...process.env, DATABASE_URL: SNAPSHOT_URL, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const after = await db.shareLink.findUniqueOrThrow({ where: { id: link }, include: { media: true } });
    expect(after.scope).toBe(ShareScope.FILES);
    const mediaIds = after.media.map((m) => m.mediaObjectId).sort((a, b) => a - b);
    expect(mediaIds).toEqual(shared);

    // What the client page lists for that link: the two shared files, never the third.
    const exposed = await db.mediaFile.findMany({
      where: shareMediaWhere({ ...after, mediaIds }),
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    expect(exposed.map((m) => m.id)).toEqual(shared);
    expect(exposed.map((m) => m.id)).not.toContain(unshared);

    const [labels] = await db.$queryRaw<{ labels: string[] }[]>`
      select array_agg(enumlabel::text order by enumsortorder) as labels
        from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'ShareScope'`;
    expect(labels?.labels).toEqual(['PROJECT', 'PLAYLIST', 'VERSION', 'FILES']);
  });
});
