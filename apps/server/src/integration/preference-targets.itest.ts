// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { prisma } from '../lib/prisma.js';
import { resolveVersionStack } from '../lib/versionStack.js';
import { markManyVisited, markVisited, visitedAtFor } from '../services/EntityVisitService.js';
import { addFavorite, listFavorites, removeFavorite } from '../services/FavoriteService.js';
import { listForUser, notifyWatchers, setWatch } from '../services/WatchService.js';
import { loadItestDatabaseUrl, snapshotDatabaseUrl } from './itestEnv.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * Phase 2b step 6d (D5): watches, favorites and visits are stored on core targets (`core.folder`
 * for a sequence, a shot or an asset; `core.project`; `core.version`), and the web API keeps V2's
 * names. Checked on the live schema through the services, then the data migration itself on the
 * `pre_targets` snapshot database (rows written in the old shape, migration file run on them).
 */

const suffix = String(Date.now());
let serial = 0;
const unique = (base: string) => `${base}-${suffix}-${String(++serial)}`;

const ids: Record<string, number> = {};

const userNamed = async (name: string) =>
  (await prisma.user.create({ data: { name, email: `${unique(name)}@itest.local`, password: 'x' } })).id;

const writeVersion = (name: string, parent: { taskId: number } | { assetId: number }) =>
  prisma.$transaction(async (tx) =>
    tx.version.create({ data: { name, mediaId: await resolveVersionStack(tx, parent) } }),
  );

beforeAll(async () => {
  await loginAdmin(await createApp({ rateLimit: false }));
  const studioId = (await prisma.studio.findFirstOrThrow()).id;
  ids.project = (
    await prisma.project.create({
      data: { studioId, name: unique('itest-pref'), slug: unique('itest-pref') },
    })
  ).id;
  const projectId = ids.project;
  ids.sq010 = (await prisma.sequence.create({ data: { projectId, code: 'SQ010', name: 'a' } })).id;
  ids.sq020 = (await prisma.sequence.create({ data: { projectId, code: 'SQ020', name: 'b' } })).id;
  ids.sh010 = (
    await prisma.shot.create({ data: { projectId, sequenceId: ids.sq010, code: 'SH010', name: 'x' } })
  ).id;
  ids.sh020 = (
    await prisma.shot.create({ data: { projectId, sequenceId: ids.sq010, code: 'SH020', name: 'y' } })
  ).id;
  ids.chair = (await prisma.asset.create({ data: { projectId, name: unique('Chair'), type: 'PROP' } })).id;
  ids.comp = (await prisma.task.create({ data: { name: 'comp', shotId: ids.sh010 } })).id;
  ids.other = (await prisma.task.create({ data: { name: 'comp', shotId: ids.sh020 } })).id;
  ids.v010 = (await writeVersion('V01', { taskId: ids.comp })).id;
  ids.v020 = (await writeVersion('V01', { taskId: ids.other })).id;
  ids.vChair = (await writeVersion('V01', { assetId: ids.chair })).id;
  ids.shotWatcher = await userNamed('shot-watcher');
  ids.assetWatcher = await userNamed('asset-watcher');
  ids.versionWatcher = await userNamed('version-watcher');
  ids.reader = await userNamed('reader');
});

const folderOf = async (shotId: number) =>
  (await prisma.shot.findUniqueOrThrow({ where: { id: shotId }, select: { folderId: true } })).folderId;

describe('watches on core targets', () => {
  it('stores a shot watch on its folder and lists it back as a shot', async () => {
    await setWatch(ids.shotWatcher ?? 0, 'SHOT', ids.sh010 ?? 0, true);
    await setWatch(ids.assetWatcher ?? 0, 'ASSET', ids.chair ?? 0, true);
    await setWatch(ids.versionWatcher ?? 0, 'VERSION', ids.v010 ?? 0, true);

    const stored = await prisma.watch.findFirstOrThrow({ where: { userId: ids.shotWatcher ?? 0 } });
    expect(stored).toMatchObject({ targetType: 'core.folder', targetId: await folderOf(ids.sh010 ?? 0) });
    expect(await listForUser(ids.shotWatcher ?? 0)).toEqual([{ targetType: 'SHOT', targetId: ids.sh010 }]);
    expect(await listForUser(ids.versionWatcher ?? 0)).toEqual([
      { targetType: 'VERSION', targetId: ids.v010 },
    ]);
  });

  it('notifies the watchers of the shot or asset above a version, and only those', async () => {
    const base = { projectId: ids.project ?? 0, messageKey: 'notification.decision' as const };
    const onShot = await notifyWatchers({ ...base, versionId: ids.v010 ?? 0 });
    expect(onShot.sort()).toEqual([ids.shotWatcher, ids.versionWatcher].sort());
    expect(await notifyWatchers({ ...base, versionId: ids.v020 ?? 0 })).toEqual([]);
    expect(await notifyWatchers({ ...base, versionId: ids.vChair ?? 0 })).toEqual([ids.assetWatcher]);
  });

  it('keeps following a shot moved to another sequence: its folder moves with it', async () => {
    await prisma.shot.update({ where: { id: ids.sh010 ?? 0 }, data: { sequenceId: ids.sq020 ?? 0 } });
    expect(await listForUser(ids.shotWatcher ?? 0)).toEqual([{ targetType: 'SHOT', targetId: ids.sh010 }]);
    const notified = await notifyWatchers({
      projectId: ids.project ?? 0,
      messageKey: 'notification.decision',
      versionId: ids.v010 ?? 0,
    });
    expect(notified).toContain(ids.shotWatcher);
  });

  it('unwatches through the same translation', async () => {
    await setWatch(ids.shotWatcher ?? 0, 'SHOT', ids.sh010 ?? 0, false);
    expect(await listForUser(ids.shotWatcher ?? 0)).toEqual([]);
  });
});

describe('favorites on core targets', () => {
  it('stores a project as core.project and a sequence or a shot as its folder, and lists them back', async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { role: 'ADMIN' } });
    await addFavorite(admin.id, 'PROJECT', ids.project ?? 0);
    await addFavorite(admin.id, 'SEQUENCE', ids.sq010 ?? 0);
    const added = await addFavorite(admin.id, 'SHOT', ids.sh020 ?? 0);
    expect(added).toMatchObject({ userId: admin.id, type: 'SHOT', entityId: ids.sh020 });

    const stored = await prisma.favorite.findMany({ where: { userId: admin.id }, orderBy: { id: 'asc' } });
    expect(stored.slice(-3).map((f) => f.targetType)).toEqual(['core.project', 'core.folder', 'core.folder']);

    const listed = await listFavorites(admin);
    const mine = listed.filter((f) => f.projectId === ids.project);
    expect(mine.map((f) => [f.type, f.entityId, f.to])).toEqual([
      ['SHOT', ids.sh020, `/shots/${String(ids.sh020)}`],
      ['SEQUENCE', ids.sq010, `/projects/${String(ids.project)}?tab=sequences&seq=${String(ids.sq010)}`],
      ['PROJECT', ids.project, `/projects/${String(ids.project)}`],
    ]);

    await removeFavorite(admin.id, 'SHOT', ids.sh020 ?? 0);
    expect((await listFavorites(admin)).some((f) => f.type === 'SHOT' && f.entityId === ids.sh020)).toBe(
      false,
    );
  });
});

describe('visits on core targets', () => {
  it('records a visit on the folder and reads it back by shot id', async () => {
    const reader = ids.reader ?? 0;
    const at = await markVisited(reader, 'SHOT', ids.sh020 ?? 0);
    const read = await visitedAtFor(reader, 'SHOT', [ids.sh010 ?? 0, ids.sh020 ?? 0]);
    expect([...read.keys()]).toEqual([ids.sh020]);
    expect(read.get(ids.sh020 ?? 0)?.getTime()).toBe(at.getTime());

    expect(await markManyVisited(reader, 'SEQUENCE', [ids.sq010 ?? 0, ids.sq020 ?? 0])).toBe(2);
    expect((await visitedAtFor(reader, 'SEQUENCE', [ids.sq010 ?? 0, ids.sq020 ?? 0])).size).toBe(2);
    const stored = await prisma.entityVisit.findMany({ where: { userId: reader } });
    expect(new Set(stored.map((v) => v.targetType))).toEqual(new Set(['core.folder']));
  });
});

// ── The data migration, on rows written in the old shape ─────────────────────

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATION = path.join(
  SERVER_DIR,
  'prisma/migrations/20261205160000_core_preference_targets/migration.sql',
);
const SNAPSHOT_URL = snapshotDatabaseUrl(loadItestDatabaseUrl(), 'pre_targets');

describe('migration core_preference_targets', () => {
  const old = new PrismaClient({ adapter: new PrismaPg({ connectionString: SNAPSHOT_URL }) });
  afterAll(() => old.$disconnect());

  /** One value from one row: the snapshot's schema is older than the client, so everything is SQL. */
  const one = async (query: Promise<{ id: number }[]>) => {
    const [row] = await query;
    if (!row) throw new Error('no row');
    return row.id;
  };

  it('moves V2 targets to core targets, and drops dangling rows and never-read visits', async () => {
    const studio = await one(old.$queryRaw`
      insert into "Studio" (name, slug, "updatedAt") values ('s', ${unique('s')}, now()) returning id`);
    const project = await one(old.$queryRaw`
      insert into "Project" ("studioId", name, slug, "updatedAt") values (${studio}, 'p', ${unique('p')}, now()) returning id`);
    const sequence = await one(old.$queryRaw`
      insert into "Sequence" ("projectId", code, name, "updatedAt") values (${project}, 'SQ010', 'a', now()) returning id`);
    const shot = await one(old.$queryRaw`
      insert into "Shot" ("projectId", "sequenceId", code, name, "updatedAt")
      values (${project}, ${sequence}, 'SH010', 'x', now()) returning id`);
    const asset = await one(old.$queryRaw`
      insert into "Asset" ("projectId", name, type, "updatedAt") values (${project}, 'Chair', 'PROP', now()) returning id`);
    const task = await one(old.$queryRaw`
      insert into "Task" (name, "shotId", "updatedAt") values ('comp', ${shot}, now()) returning id`);
    const version = await one(old.$queryRaw`
      insert into "Version" (name, media_id, "updatedAt")
      select 'V01', t.media_id, now() from "Task" t where t.id = ${task} returning id`);
    const user = await one(old.$queryRaw`
      insert into "User" (name, email, password, "updatedAt") values ('u', ${`${unique('u')}@itest.local`}, 'x', now())
      returning id`);
    const folder = async (table: 'Sequence' | 'Shot' | 'Asset', id: number) =>
      one(old.$queryRawUnsafe(`select folder_id as id from "${table}" where id = $1`, id));

    await old.$executeRaw`insert into "Watch" ("userId", "targetType", "targetId") values
      (${user}, 'SHOT', ${shot}), (${user}, 'ASSET', ${asset}), (${user}, 'VERSION', ${version}),
      (${user}, 'SHOT', 999999), (${user}, 'VERSION', 999999)`;
    await old.$executeRaw`insert into "Favorite" ("userId", type, "entityId") values
      (${user}, 'PROJECT', ${project}), (${user}, 'SEQUENCE', ${sequence}), (${user}, 'SHOT', ${shot}),
      (${user}, 'ASSET', 999999)`;
    await old.$executeRaw`insert into "EntityVisit" ("userId", "targetType", "targetId") values
      (${user}, 'SHOT', ${shot}), (${user}, 'ASSET', ${asset}), (${user}, 'TASK', ${task}),
      (${user}, 'PROJECT', ${project}), (${user}, 'SEQUENCE', 999999)`;

    execFileSync(
      'node',
      [path.join(SERVER_DIR, 'node_modules/prisma/build/index.js'), 'db', 'execute', '--file', MIGRATION],
      {
        cwd: SERVER_DIR,
        env: { ...process.env, DATABASE_URL: SNAPSHOT_URL, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const rows = (table: string) =>
      old.$queryRawUnsafe<{ targetType: string; targetId: number }[]>(
        `select "targetType", "targetId" from "${table}" where "userId" = $1 order by "targetType", "targetId"`,
        user,
      );
    const sorted = (list: { targetType: string; targetId: number }[]) =>
      [...list].sort((a, b) => a.targetType.localeCompare(b.targetType) || a.targetId - b.targetId);

    expect(await rows('Watch')).toEqual(
      sorted([
        { targetType: 'core.folder', targetId: await folder('Shot', shot) },
        { targetType: 'core.folder', targetId: await folder('Asset', asset) },
        { targetType: 'core.version', targetId: version },
      ]),
    );
    expect(await rows('Favorite')).toEqual(
      sorted([
        { targetType: 'core.project', targetId: project },
        { targetType: 'core.folder', targetId: await folder('Sequence', sequence) },
        { targetType: 'core.folder', targetId: await folder('Shot', shot) },
      ]),
    );
    expect(await rows('EntityVisit')).toEqual(
      sorted([
        { targetType: 'core.folder', targetId: await folder('Shot', shot) },
        { targetType: 'core.folder', targetId: await folder('Asset', asset) },
      ]),
    );

    // The enums are gone, and a target type keeps the `<owner>.<type>` shape.
    const [types] = await old.$queryRaw<{ n: bigint }[]>`
      select count(*) as n from pg_type where typname in ('WatchTargetType', 'EntityType', 'VisitTargetType')`;
    expect(types?.n).toBe(0n);
    await expect(
      old.$executeRaw`insert into "Watch" ("userId", "targetType", "targetId") values (${user}, 'SHOT', 1)`,
    ).rejects.toThrow();
  });
});
