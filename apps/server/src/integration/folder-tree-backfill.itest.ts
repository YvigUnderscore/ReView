// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../generated/prisma/client.js';
import { loadItestDatabaseUrl, snapshotDatabaseUrl } from './itestEnv.js';

/**
 * The tree backfill (migration 20261204060000_core_folder_tree_backfill) on a stress project: the
 * V2 shapes the migration has to place (episodes on and off, shots without sequence, codes that
 * differ only by case or carry a slash, tasks with and without department, versions put directly
 * on an asset, trash at every level). The migration already ran on the empty test database; the
 * test builds the project, runs the file again (it only places what has no folder yet), and checks
 * the tree and the §8 invariants. No real V2 database was available (owner, 4 December 2026).
 *
 * The backfill reads `Version.taskId` / `Version.assetId`, which step 6c drops: the test runs on the
 * pre-contract database (`globalSetup`), migrated up to that step, as a V2 instance is when its
 * upgrade runs the backfill. Versions are written there in SQL: the client no longer knows those
 * columns.
 */

const DATABASE_URL = snapshotDatabaseUrl(loadItestDatabaseUrl(), 'pre_contract');
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DATABASE_URL }) });
afterAll(() => prisma.$disconnect());

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATION = path.join(
  SERVER_DIR,
  'prisma/migrations/20261204060000_core_folder_tree_backfill/migration.sql',
);

/** Runs the migration file as `migrate deploy` would, on the test database. */
const runBackfill = () =>
  execFileSync(
    'node',
    [path.join(SERVER_DIR, 'node_modules/prisma/build/index.js'), 'db', 'execute', '--file', MIGRATION],
    {
      cwd: SERVER_DIR,
      env: { ...process.env, DATABASE_URL, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

interface FolderRow {
  id: number;
  parentId: number | null;
  name: string;
  path: string;
  deletedAt: Date | null;
  batch: string | null;
}

const foldersOf = (projectId: number) =>
  prisma.$queryRaw<FolderRow[]>`
    select id, parent_id as "parentId", name, path::text as path, deleted_at as "deletedAt", deleted_batch_id::text as batch
      from folder where project_id = ${projectId} order by id`;

/** The folder at a path of names from the top (`['Shots', 'SQ010', 'SH010']`). */
const folderAt = (folders: FolderRow[], names: string[]): FolderRow => {
  let parentId: number | null = null;
  let found: FolderRow | undefined;
  for (const name of names) {
    found = folders.find((f) => f.parentId === parentId && f.name === name);
    if (!found) throw new Error(`no folder ${names.join('/')} (stopped at ${name})`);
    parentId = found.id;
  }
  if (!found) throw new Error('empty path');
  return found;
};

const mediaIn = (folderId: number) =>
  prisma.media.findMany({
    where: { folderId },
    orderBy: { order: 'asc' },
    select: { id: true, name: true, deletedAt: true },
  });

/**
 * The tree of some projects as sorted lines a person can read: each folder and media by its path of
 * names (`[t]` when trashed), and each version by the media it sits in. Ids and order left out, so
 * two builds of the same data compare equal.
 */
const treeOf = async (projectIds: number[]): Promise<string[]> => {
  const rows = await prisma.$queryRaw<{ line: string }[]>`
    with recursive named as (
      select f.id, f.name::text as names, f.deleted_at from folder f
       where f.parent_id is null and f.project_id = any(${projectIds}::int[])
      union all
      select c.id, n.names || '/' || c.name, c.deleted_at from folder c join named n on n.id = c.parent_id
    )
    select 'folder ' || n.names || case when n.deleted_at is null then '' else ' [t]' end as line from named n
    union all
    select 'media ' || n.names || '/' || m.name || case when m.deleted_at is null then '' else ' [t]' end
      from media m join named n on n.id = m.folder_id
    union all
    select 'version ' || v.id || ' in ' || n.names || '/' || m.name
      from "Version" v join media m on m.id = v.media_id join named n on n.id = m.folder_id`;
  return rows.map((r) => r.line).sort();
};

/** Takes a project's folders and media away and clears the links to them, as before the backfill. */
const forgetTree = async (projectIds: number[]) => {
  // `media_id` and `folder_id` are not among the columns the mirror's triggers watch.
  await prisma.$executeRaw`
    update "Version" set media_id = null
     where media_id in (select id from media where project_id = any(${projectIds}::int[]))`;
  await prisma.$executeRaw`
    update "Task" set media_id = null
     where media_id in (select id from media where project_id = any(${projectIds}::int[]))`;
  await prisma.$executeRaw`update "Episode" set folder_id = null where "projectId" = any(${projectIds}::int[])`;
  await prisma.$executeRaw`update "Sequence" set folder_id = null where "projectId" = any(${projectIds}::int[])`;
  await prisma.$executeRaw`update "Shot" set folder_id = null where "projectId" = any(${projectIds}::int[])`;
  await prisma.$executeRaw`update "Asset" set folder_id = null where "projectId" = any(${projectIds}::int[])`;
  await prisma.$executeRaw`delete from folder where project_id = any(${projectIds}::int[])`;
};

let mirrorTree: string[] = [];
let studioId = 0;
let projectId = 0;
let noEpisodesProjectId = 0;
const ids: Record<string, number> = {};
const suffix = String(Date.now());

// Scoped to the test project: a studio-wide department would change how other test files group tasks.
const department = async (name: string) =>
  (
    await prisma.department.create({
      data: { studioId, projectId, key: `${name.toLowerCase()}-${suffix}`, name },
    })
  ).id;

const task = async (
  name: string,
  owner: { shotId?: number; assetId?: number },
  departmentId?: number,
  order = 0,
) =>
  (await prisma.task.create({ data: { name, order, ...owner, ...(departmentId ? { departmentId } : {}) } }))
    .id;

/** A V2 version row, written as V2 wrote it: under its task or its asset (the mirror files it). */
const version = async (
  name: string,
  owner: { taskId?: number; assetId?: number },
  extra: { deletedAt?: Date; departmentId?: number } = {},
) => {
  const [row] = await prisma.$queryRaw<{ id: number }[]>`
    insert into "Version" (name, "taskId", "assetId", "departmentId", "deletedAt", "updatedAt")
    values (${name}, ${owner.taskId ?? null}::int, ${owner.assetId ?? null}::int,
            ${extra.departmentId ?? null}::int, ${extra.deletedAt ?? null}::timestamp(3), now())
    returning id`;
  if (!row) throw new Error(`version ${name} not written`);
  return row.id;
};

beforeAll(async () => {
  studioId = (
    await prisma.studio.create({
      data: { name: `itest-backfill-${suffix}`, slug: `itest-backfill-${suffix}` },
    })
  ).id;
  const project = await prisma.project.create({
    data: {
      studioId,
      name: `itest-backfill-${suffix}`,
      slug: `itest-backfill-${suffix}`,
      episodesEnabled: true,
    },
  });
  projectId = project.id;
  const comp = await department('Comp');
  const anim = await department('Anim');
  ids.comp = comp;

  const ep = await prisma.episode.create({ data: { projectId, code: 'EP01', name: 'Episode one' } });
  const sq010 = await prisma.sequence.create({
    data: { projectId, episodeId: ep.id, code: 'SQ010', name: 'a', order: 1 },
  });
  const sq020 = await prisma.sequence.create({ data: { projectId, code: 'SQ020', name: 'b', order: 2 } });
  const trashedAt = new Date('2026-11-01T10:00:00Z');
  const sq030 = await prisma.sequence.create({
    data: { projectId, code: 'SQ030', name: 'c', order: 3, deletedAt: trashedAt },
  });

  const sh010 = await prisma.shot.create({
    data: { projectId, sequenceId: sq010.id, code: 'SH010', name: 'x', order: 1 },
  });
  // V2 allowed both: the code is unique case-sensitively only.
  const sh010lower = await prisma.shot.create({
    data: { projectId, sequenceId: sq010.id, code: 'sh010', name: 'y', order: 2 },
  });
  const slash = await prisma.shot.create({
    data: { projectId, sequenceId: sq020.id, code: ' A/B ', name: 'z' },
  });
  const loose = await prisma.shot.create({ data: { projectId, code: 'SH999', name: 'no sequence' } });
  const underTrash = await prisma.shot.create({
    data: { projectId, sequenceId: sq030.id, code: 'SH030', name: 'w' },
  });
  const trashedShot = await prisma.shot.create({
    data: {
      projectId,
      sequenceId: sq020.id,
      code: 'SH040',
      name: 'v',
      deletedAt: new Date('2026-11-02T10:00:00Z'),
    },
  });
  Object.assign(ids, { sh010: sh010.id, sh010lower: sh010lower.id, slash: slash.id, loose: loose.id });
  Object.assign(ids, { underTrash: underTrash.id, trashedShot: trashedShot.id, sq030: sq030.id });

  const compTask = await task('comp', { shotId: sh010.id }, comp);
  const animTask = await task('anim', { shotId: sh010.id }, anim);
  const layoutA = await task('layout', { shotId: sh010.id }, undefined, 1);
  const layoutB = await task('layout', { shotId: sh010.id }, undefined, 2);
  const trashTask = await task('comp', { shotId: underTrash.id }, comp);
  Object.assign(ids, { compTask, animTask, layoutA, layoutB, trashTask });
  ids.v1 = await version('V01', { taskId: compTask });
  ids.v2 = await version('V02', { taskId: compTask });
  ids.vTrashed = await version('V03', { taskId: compTask }, { deletedAt: new Date('2026-11-03T10:00:00Z') });
  ids.vUnderTrash = await version('V01', { taskId: trashTask });
  ids.vLayoutB = await version('V01', { taskId: layoutB });

  const hero = await prisma.asset.create({ data: { projectId, name: 'Hero', type: 'CHARACTER' } });
  const chair = await prisma.asset.create({
    data: { projectId, name: 'Chair', type: 'PROP', typeLabel: ' Furniture ' },
  });
  const sofa = await prisma.asset.create({
    data: { projectId, name: 'Sofa', type: 'OTHER', typeLabel: 'furniture' },
  });
  Object.assign(ids, { hero: hero.id, chair: chair.id, sofa: sofa.id });
  ids.heroMainTask = await task('main', { assetId: hero.id });
  ids.vHeroTask = await version('V01', { taskId: ids.heroMainTask });
  ids.vHeroDirect = await version('V01', { assetId: hero.id });
  ids.vHeroComp = await version('V02', { assetId: hero.id }, { departmentId: comp });

  // Episodes off: the episode gets no folder and its sequence sits directly under Shots.
  const flat = await prisma.project.create({
    data: { studioId, name: `itest-backfill-flat-${suffix}`, slug: `itest-backfill-flat-${suffix}` },
  });
  noEpisodesProjectId = flat.id;
  const hiddenEp = await prisma.episode.create({
    data: { projectId: flat.id, code: 'EP09', name: 'hidden' },
  });
  ids.hiddenEp = hiddenEp.id;
  await prisma.sequence.create({
    data: { projectId: flat.id, episodeId: hiddenEp.id, code: 'SQ900', name: 'q' },
  });

  // The mirror (migration core_pipeline_tree_mirror) already placed all of it while it was
  // written. Its tree is kept to compare, then taken off so the backfill builds its own.
  mirrorTree = await treeOf([projectId, noEpisodesProjectId]);
  await forgetTree([projectId, noEpisodesProjectId]);
  runBackfill();
});

describe('tree backfill — shape', () => {
  it('builds Shots/Episode/Sequence/Shot/Department and places tasks as media', async () => {
    const folders = await foldersOf(projectId);
    const shot = folderAt(folders, ['Shots', 'EP01', 'SQ010', 'SH010']);
    expect(shot.path.split('.')).toHaveLength(4);
    expect((await prisma.shot.findUniqueOrThrow({ where: { id: ids.sh010 } })).folderId).toBe(shot.id);

    const comp = folderAt(folders, ['Shots', 'EP01', 'SQ010', 'SH010', 'Comp']);
    expect((await mediaIn(comp.id)).map((m) => m.name)).toEqual(['comp']);
    expect((await mediaIn(shot.id)).map((m) => m.name)).toEqual(['layout', 'layout (2)']);
    const compTask = await prisma.task.findUniqueOrThrow({ where: { id: ids.compTask } });
    const [compMedia] = await mediaIn(comp.id);
    expect(compTask.mediaId).toBe(compMedia?.id);
  });

  it('numbers names that differ only by case, and makes codes legal folder names', async () => {
    const folders = await foldersOf(projectId);
    folderAt(folders, ['Shots', 'EP01', 'SQ010', 'sh010 (2)']);
    folderAt(folders, ['Shots', 'SQ020', 'A_B']);
    folderAt(folders, ['Shots', 'SH999']);
  });

  it('groups asset types case-insensitively and puts versions made on the asset in `main`', async () => {
    const folders = await foldersOf(projectId);
    folderAt(folders, ['Assets', 'Furniture', 'Chair']);
    folderAt(folders, ['Assets', 'Furniture', 'Sofa']);
    const hero = folderAt(folders, ['Assets', 'Character', 'Hero']);
    // The task keeps its name; the asset's own versions become `main (2)`.
    expect((await mediaIn(hero.id)).map((m) => m.name)).toEqual(['main', 'main (2)']);
    const heroComp = folderAt(folders, ['Assets', 'Character', 'Hero', 'Comp']);
    const [compMain] = await mediaIn(heroComp.id);
    expect(compMain?.name).toBe('main');
    const direct = await prisma.version.findUniqueOrThrow({ where: { id: ids.vHeroComp } });
    expect(direct.mediaId).toBe(compMain?.id);
  });

  it('leaves episodes out where the project hides them', async () => {
    const folders = await foldersOf(noEpisodesProjectId);
    folderAt(folders, ['Shots', 'SQ900']);
    expect(folders.some((f) => f.name === 'EP09')).toBe(false);
    expect((await prisma.episode.findUniqueOrThrow({ where: { id: ids.hiddenEp } })).folderId).toBeNull();
  });
});

describe('tree backfill — trash', () => {
  it('trashes a trashed entity with its own batch and puts what V2 hid with it in that batch', async () => {
    const folders = await foldersOf(projectId);
    const sequence = folders.find((f) => f.name === 'SQ030');
    const shot = folders.find((f) => f.name === 'SH030');
    expect(sequence?.deletedAt?.toISOString()).toBe('2026-11-01T10:00:00.000Z');
    expect(sequence?.batch).toBeTruthy();
    expect(shot?.batch).toBe(sequence?.batch);
    const media = await prisma.task.findUniqueOrThrow({
      where: { id: ids.trashTask },
      select: { media: true },
    });
    expect(media.media?.deletedBatchId).toBe(sequence?.batch);

    const trashedShot = folders.find((f) => f.name === 'SH040');
    expect(trashedShot?.batch).toBeTruthy();
    expect(trashedShot?.batch).not.toBe(sequence?.batch);
  });

  it('gives a version trashed on its own its own batch, and leaves live versions alone', async () => {
    const trashed = await prisma.version.findUniqueOrThrow({ where: { id: ids.vTrashed } });
    const live = await prisma.version.findUniqueOrThrow({ where: { id: ids.vUnderTrash } });
    expect(trashed.deletedBatchId).toBeTruthy();
    // V2 behaviour is unchanged: a version under a trashed sequence keeps deletedAt null.
    expect(live.deletedAt).toBeNull();
    expect(live.deletedBatchId).toBeNull();
  });
});

describe('tree backfill — §8 invariants', () => {
  it('gives every version of the project a media, and the media its latest live version as head', async () => {
    const [orphans] = await prisma.$queryRaw<{ n: bigint }[]>`
      select count(*) as n from "Version" v
        left join "Task" t on t.id = v."taskId"
        left join "Shot" s on s.id = t."shotId"
        left join "Asset" ta on ta.id = t."assetId"
        left join "Asset" a on a.id = v."assetId"
       where v.media_id is null and ${projectId} in (s."projectId", ta."projectId", a."projectId")`;
    expect(orphans?.n).toBe(0n);
    const compMedia = await prisma.task.findUniqueOrThrow({
      where: { id: ids.compTask },
      select: { media: true },
    });
    expect(compMedia.media?.headVersionId).toBe(ids.v2);
  });

  it('gives every shot, sequence, asset and task a folder or media, one each', async () => {
    const [unplaced] = await prisma.$queryRaw<{ n: bigint }[]>`
      select (select count(*) from "Shot" where "projectId" = ${projectId} and folder_id is null)
           + (select count(*) from "Sequence" where "projectId" = ${projectId} and folder_id is null)
           + (select count(*) from "Asset" where "projectId" = ${projectId} and folder_id is null)
           + (select count(*) from "Task" t join "Shot" s on s.id = t."shotId" where s."projectId" = ${projectId} and t.media_id is null)
           as n`;
    expect(unplaced?.n).toBe(0n);
  });

  it('leaves no two live siblings with the same name', async () => {
    const [dupes] = await prisma.$queryRaw<{ n: bigint }[]>`
      select count(*) as n from (
        select 1 from folder where deleted_at is null group by project_id, coalesce(parent_id, 0), lower(name) having count(*) > 1
      ) d`;
    expect(dupes?.n).toBe(0n);
  });
});

describe('tree backfill — the mirror agrees', () => {
  it('builds the same tree as the mirror did while the data was written', async () => {
    expect(mirrorTree.length).toBeGreaterThan(30);
    expect(await treeOf([projectId, noEpisodesProjectId])).toEqual(mirrorTree);
  });
});

describe('tree backfill — re-run and event', () => {
  it('writes one organisedAsFolders event for the project, and a second run changes nothing', async () => {
    const eventsFor = () =>
      prisma.$queryRaw<{ payload: { folders: number; media: number } }[]>`
        select payload from core.event
         where type = 'project.organisedAsFolders' and (payload->>'projectId')::int = ${projectId}`;
    const before = await foldersOf(projectId);
    const events = await eventsFor();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.folders).toBe(before.length);

    runBackfill();
    expect(await foldersOf(projectId)).toEqual(before);
    expect(await eventsFor()).toHaveLength(1);
  });

  it('places what was added since the last run under the existing roots', async () => {
    const shot = await prisma.shot.create({ data: { projectId, code: 'SH777', name: 'late' } });
    runBackfill();
    const folders = await foldersOf(projectId);
    const placed = folderAt(folders, ['Shots', 'SH777']);
    expect((await prisma.shot.findUniqueOrThrow({ where: { id: shot.id } })).folderId).toBe(placed.id);
    expect(folders.filter((f) => f.parentId === null && f.name === 'Shots')).toHaveLength(1);
  });
});
