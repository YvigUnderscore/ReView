// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import { resolveVersionStack, type VersionParentInput } from '../lib/versionStack.js';
import {
  purgeAsset,
  purgeEpisode,
  purgeProject,
  purgeSequence,
  purgeShot,
  purgeVersion,
  restoreAsset,
  restoreEpisode,
  restoreSequence,
  restoreShot,
  softDeleteAsset,
  softDeleteEpisode,
  softDeleteSequence,
  softDeleteShot,
  softDeleteVersion,
} from '../lib/trash.js';
import { bulkMoveShots } from '../services/BulkService.js';
import { duplicateProject } from '../services/ProjectService.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * The tree mirror (migration core_pipeline_tree_mirror): V2 writes the pipeline as it always did,
 * through its own services and trash, and the folder tree follows in the same transaction. Each
 * test checks the tree where it changed, and that the drift probe (`pipeline_tree_drift()`) finds
 * nothing anywhere in the database.
 */

interface Drift {
  entity: string;
  entity_id: number;
  problem: string;
}

const drift = () => prisma.$queryRaw<Drift[]>`select * from pipeline_tree_drift()`;

interface FolderRow {
  id: number;
  parentId: number | null;
  name: string;
  deletedAt: Date | null;
  batch: string | null;
}

const foldersOf = (projectId: number) =>
  prisma.$queryRaw<FolderRow[]>`
    select id, parent_id as "parentId", name, deleted_at as "deletedAt", deleted_batch_id::text as batch
      from folder where project_id = ${projectId} order by id`;

/** The path of names from the top to a folder (`Shots/SQ010/SH010`). */
const pathOf = (folders: FolderRow[], id: number | null): string => {
  const names: string[] = [];
  let current = folders.find((f) => f.id === id);
  while (current) {
    names.unshift(current.name);
    const parentId = current.parentId;
    current = folders.find((f) => f.id === parentId);
  }
  return names.join('/');
};

const folderPath = async (projectId: number, folderId: number | null) =>
  pathOf(await foldersOf(projectId), folderId);

const shotFolder = async (shotId: number) =>
  (await prisma.shot.findUniqueOrThrow({ where: { id: shotId } })).folderId;

/** Where a task's media sits, as `folder path/media name`. */
const taskMediaPath = async (projectId: number, taskId: number) => {
  const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId }, select: { media: true } });
  if (!task.media) return null;
  return `${await folderPath(projectId, task.media.folderId)}/${task.media.name}`;
};

const versionMedia = async (versionId: number) =>
  (await prisma.version.findUniqueOrThrow({ where: { id: versionId } })).mediaId;

/** Writes a version as V2's services do since step 6a: in its stack, in one transaction. */
const writeVersion = (name: string, parent: VersionParentInput) =>
  prisma.$transaction(async (tx) =>
    tx.version.create({ data: { name, mediaId: await resolveVersionStack(tx, parent) } }),
  );

/** Moves a version to the stack of `parent`, keeping it where it is when that stack still fits. */
const moveVersion = (versionId: number, currentMediaId: number | null, parent: VersionParentInput) =>
  prisma.$transaction(async (tx) =>
    tx.version.update({
      where: { id: versionId },
      data: { mediaId: await resolveVersionStack(tx, parent, currentMediaId) },
    }),
  );

let studioId = 0;
let adminId = 0;
let projectId = 0;
const suffix = String(Date.now());
let serial = 0;
const unique = (base: string) => `${base}-${suffix}-${String(++serial)}`;

const newProject = async (episodesEnabled = false) =>
  (
    await prisma.project.create({
      data: { studioId, name: unique('itest-mirror'), slug: unique('itest-mirror'), episodesEnabled },
    })
  ).id;

const department = async (name: string, inProject = projectId) =>
  (
    await prisma.department.create({
      data: { studioId, projectId: inProject, key: unique(name.toLowerCase()), name },
    })
  ).id;

beforeAll(async () => {
  await loginAdmin(await createApp({ rateLimit: false }));
  studioId = (await prisma.studio.findFirstOrThrow()).id;
  adminId = (await prisma.user.findFirstOrThrow({ where: { role: 'ADMIN' } })).id;
});

beforeEach(async () => {
  projectId = await newProject();
});

describe('pipeline tree mirror — creation', () => {
  it('places shots, tasks and versions as V2 writes them', async () => {
    const comp = await department('Comp');
    const sequence = await prisma.sequence.create({ data: { projectId, code: 'SQ010', name: 'a' } });
    const shot = await prisma.shot.create({
      data: { projectId, sequenceId: sequence.id, code: 'SH010', name: 'x' },
    });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id, departmentId: comp } });
    const loose = await prisma.task.create({ data: { name: 'layout', shotId: shot.id } });
    const v1 = await writeVersion('V01', { taskId: task.id });
    const v2 = await writeVersion('V02', { taskId: task.id });

    expect(await folderPath(projectId, await shotFolder(shot.id))).toBe('Shots/SQ010/SH010');
    expect(await taskMediaPath(projectId, task.id)).toBe('Shots/SQ010/SH010/Comp/comp');
    expect(await taskMediaPath(projectId, loose.id)).toBe('Shots/SQ010/SH010/layout');
    const media = await prisma.task.findUniqueOrThrow({ where: { id: task.id }, select: { media: true } });
    expect(await versionMedia(v1.id)).toBe(media.media?.id);
    expect(media.media?.headVersionId).toBe(v2.id);
    expect(await drift()).toEqual([]);
  });

  it('files assets by type and puts versions made on the asset in `main`', async () => {
    const comp = await department('Comp');
    const chair = await prisma.asset.create({
      data: { projectId, name: 'Chair', type: 'PROP', typeLabel: 'Furniture' },
    });
    const direct = await writeVersion('V01', { assetId: chair.id });
    const inComp = await writeVersion('V02', { assetId: chair.id, departmentId: comp });
    const second = await writeVersion('V03', { assetId: chair.id, departmentId: comp });

    const folders = await foldersOf(projectId);
    const chairFolder = (await prisma.asset.findUniqueOrThrow({ where: { id: chair.id } })).folderId;
    expect(pathOf(folders, chairFolder)).toBe('Assets/Furniture/Chair');
    const mainOf = async (versionId: number) => {
      const media = await prisma.media.findUniqueOrThrow({
        where: { id: (await versionMedia(versionId)) ?? 0 },
      });
      return `${pathOf(await foldersOf(projectId), media.folderId)}/${media.name}`;
    };
    expect(await mainOf(direct.id)).toBe('Assets/Furniture/Chair/main');
    expect(await mainOf(inComp.id)).toBe('Assets/Furniture/Chair/Comp/main');
    expect(await versionMedia(second.id)).toBe(await versionMedia(inComp.id));
    expect(await drift()).toEqual([]);
  });

  it('numbers a name a live sibling already uses, ignoring case', async () => {
    const upper = await prisma.shot.create({ data: { projectId, code: 'SH010', name: 'x' } });
    const lower = await prisma.shot.create({ data: { projectId, code: 'sh010', name: 'y' } });
    expect(await folderPath(projectId, await shotFolder(upper.id))).toBe('Shots/SH010');
    expect(await folderPath(projectId, await shotFolder(lower.id))).toBe('Shots/sh010 (2)');
    expect(await drift()).toEqual([]);
  });
});

describe('pipeline tree mirror — renames and moves', () => {
  it('follows a shot code change and a bulk move to another sequence, versions included', async () => {
    const sq010 = await prisma.sequence.create({ data: { projectId, code: 'SQ010', name: 'a' } });
    const sq020 = await prisma.sequence.create({ data: { projectId, code: 'SQ020', name: 'b' } });
    const shot = await prisma.shot.create({
      data: { projectId, sequenceId: sq010.id, code: 'SH010', name: 'x' },
    });
    const task = await prisma.task.create({ data: { name: 'anim', shotId: shot.id } });
    const version = await writeVersion('V01', { taskId: task.id });
    const mediaBefore = await versionMedia(version.id);

    await prisma.shot.update({ where: { id: shot.id }, data: { code: 'SH011' } });
    expect(await folderPath(projectId, await shotFolder(shot.id))).toBe('Shots/SQ010/SH011');

    expect(await bulkMoveShots({ id: adminId, role: 'ADMIN' }, [shot.id], sq020.id)).toBe(1);
    expect(await taskMediaPath(projectId, task.id)).toBe('Shots/SQ020/SH011/anim');
    expect(await versionMedia(version.id)).toBe(mediaBefore);

    expect(await bulkMoveShots({ id: adminId, role: 'ADMIN' }, [shot.id], null)).toBe(1);
    expect(await folderPath(projectId, await shotFolder(shot.id))).toBe('Shots/SH011');
    expect(await drift()).toEqual([]);
  });

  it('moves a task between departments and drops the department folder it leaves empty', async () => {
    const comp = await department('Comp');
    const light = await department('Light');
    const shot = await prisma.shot.create({ data: { projectId, code: 'SH010', name: 'x' } });
    const task = await prisma.task.create({ data: { name: 'main', shotId: shot.id, departmentId: comp } });

    await prisma.task.update({ where: { id: task.id }, data: { departmentId: light, name: 'light' } });
    expect(await taskMediaPath(projectId, task.id)).toBe('Shots/SH010/Light/light');
    expect((await foldersOf(projectId)).some((f) => f.name === 'Comp')).toBe(false);
    expect(await drift()).toEqual([]);
  });

  it('renames department folders with their department', async () => {
    const comp = await department('Comp');
    const shot = await prisma.shot.create({ data: { projectId, code: 'SH010', name: 'x' } });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id, departmentId: comp } });

    await prisma.department.update({ where: { id: comp }, data: { name: 'Compositing' } });
    expect(await taskMediaPath(projectId, task.id)).toBe('Shots/SH010/Compositing/comp');
    expect(await drift()).toEqual([]);
  });

  it('moves an asset to its new type folder and its own versions to the matching `main`', async () => {
    const comp = await department('Comp');
    const hero = await prisma.asset.create({ data: { projectId, name: 'Hero', type: 'CHARACTER' } });
    const version = await writeVersion('V01', { assetId: hero.id });
    const firstMain = await versionMedia(version.id);

    await prisma.asset.update({ where: { id: hero.id }, data: { type: 'PROP' } });
    const folders = await foldersOf(projectId);
    const heroFolder = (await prisma.asset.findUniqueOrThrow({ where: { id: hero.id } })).folderId;
    expect(pathOf(folders, heroFolder)).toBe('Assets/Prop/Hero');
    expect(folders.some((f) => f.name === 'Character')).toBe(false);

    await moveVersion(version.id, firstMain, { assetId: hero.id, departmentId: comp });
    const media = await prisma.media.findUniqueOrThrow({
      where: { id: (await versionMedia(version.id)) ?? 0 },
    });
    expect(`${await folderPath(projectId, media.folderId)}/${media.name}`).toBe('Assets/Prop/Hero/Comp/main');
    // The `main` it left was empty: it is gone.
    expect(await prisma.media.findUnique({ where: { id: firstMain ?? 0 } })).toBeNull();
    expect(media.headVersionId).toBe(version.id);
    expect(await drift()).toEqual([]);
  });

  it('gives episodes folders when the project turns them on, and takes them back when it turns them off', async () => {
    const episode = await prisma.episode.create({ data: { projectId, code: 'EP01', name: 'one' } });
    const sequence = await prisma.sequence.create({
      data: { projectId, episodeId: episode.id, code: 'SQ010', name: 'a' },
    });
    const sequenceFolder = async () =>
      (await prisma.sequence.findUniqueOrThrow({ where: { id: sequence.id } })).folderId;
    expect(await folderPath(projectId, await sequenceFolder())).toBe('Shots/SQ010');

    await prisma.project.update({ where: { id: projectId }, data: { episodesEnabled: true } });
    expect(await folderPath(projectId, await sequenceFolder())).toBe('Shots/EP01/SQ010');
    expect(await drift()).toEqual([]);

    await prisma.project.update({ where: { id: projectId }, data: { episodesEnabled: false } });
    expect(await folderPath(projectId, await sequenceFolder())).toBe('Shots/SQ010');
    expect((await prisma.episode.findUniqueOrThrow({ where: { id: episode.id } })).folderId).toBeNull();
    expect(await drift()).toEqual([]);
  });
});

describe('pipeline tree mirror — trash', () => {
  it('trashes a sequence with its shots and restores them, through V2 trash', async () => {
    const sequence = await prisma.sequence.create({ data: { projectId, code: 'SQ010', name: 'a' } });
    const shot = await prisma.shot.create({
      data: { projectId, sequenceId: sequence.id, code: 'SH010', name: 'x' },
    });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id } });
    const version = await writeVersion('V01', { taskId: task.id });

    await softDeleteSequence(sequence.id);
    let folders = await foldersOf(projectId);
    expect(folders.filter((f) => f.name !== 'Shots').every((f) => f.deletedAt !== null)).toBe(true);
    const media = await prisma.media.findUniqueOrThrow({
      where: { id: (await versionMedia(version.id)) ?? 0 },
    });
    expect(media.deletedAt).not.toBeNull();
    // V2 does not trash versions with their shot; neither does the mirror.
    expect((await prisma.version.findUniqueOrThrow({ where: { id: version.id } })).deletedAt).toBeNull();
    expect(await drift()).toEqual([]);

    await restoreSequence(sequence.id);
    folders = await foldersOf(projectId);
    expect(folders.every((f) => f.deletedAt === null && f.batch === null)).toBe(true);
    expect((await prisma.media.findUniqueOrThrow({ where: { id: media.id } })).deletedAt).toBeNull();
    expect(await drift()).toEqual([]);
  });

  it('restores under the next free name when a live sibling took it meanwhile', async () => {
    const shot = await prisma.shot.create({ data: { projectId, code: 'SH010', name: 'x' } });
    await softDeleteShot(shot.id);
    const newcomer = await prisma.shot.create({ data: { projectId, code: 'sh010', name: 'y' } });
    expect(await folderPath(projectId, await shotFolder(newcomer.id))).toBe('Shots/sh010');

    await restoreShot(shot.id);
    expect(await folderPath(projectId, await shotFolder(shot.id))).toBe('Shots/SH010 (2)');
    expect(await drift()).toEqual([]);
  });

  it('keeps a shot trashed on its own in the trash when its sequence comes back', async () => {
    const sequence = await prisma.sequence.create({ data: { projectId, code: 'SQ010', name: 'a' } });
    const kept = await prisma.shot.create({
      data: { projectId, sequenceId: sequence.id, code: 'SH010', name: 'x' },
    });
    const binned = await prisma.shot.create({
      data: { projectId, sequenceId: sequence.id, code: 'SH020', name: 'y' },
    });
    await softDeleteShot(binned.id);
    // Trashing the sequence the way an operator script might: the sequence alone.
    await prisma.sequence.update({ where: { id: sequence.id }, data: { deletedAt: new Date() } });
    await prisma.sequence.update({ where: { id: sequence.id }, data: { deletedAt: null } });

    const folders = await foldersOf(projectId);
    const keptFolder = await shotFolder(kept.id);
    const binnedFolder = await shotFolder(binned.id);
    expect(folders.find((f) => f.id === keptFolder)?.deletedAt).toBeNull();
    expect(folders.find((f) => f.id === binnedFolder)?.deletedAt).not.toBeNull();
    expect(await drift()).toEqual([]);
  });

  it('follows episode and asset trash, and gives a version V2 trashes its own batch', async () => {
    await prisma.project.update({ where: { id: projectId }, data: { episodesEnabled: true } });
    const episode = await prisma.episode.create({ data: { projectId, code: 'EP01', name: 'one' } });
    const asset = await prisma.asset.create({ data: { projectId, name: 'Hero', type: 'CHARACTER' } });
    const version = await writeVersion('V01', { assetId: asset.id });

    await softDeleteEpisode(episode.id);
    await softDeleteAsset(asset.id);
    const folderOf = async (folderId: number | null) =>
      (await foldersOf(projectId)).find((f) => f.id === folderId);
    const episodeFolder = (await prisma.episode.findUniqueOrThrow({ where: { id: episode.id } })).folderId;
    const assetFolder = (await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } })).folderId;
    expect((await folderOf(episodeFolder))?.deletedAt).not.toBeNull();
    expect((await folderOf(assetFolder))?.deletedAt).not.toBeNull();
    // V2 trashes the asset's versions itself; each gets its own batch, apart from the folder's.
    const trashedVersion = await prisma.version.findUniqueOrThrow({ where: { id: version.id } });
    expect(trashedVersion.deletedBatchId).toBeTruthy();
    expect(trashedVersion.deletedBatchId).not.toBe((await folderOf(assetFolder))?.batch);
    expect(await drift()).toEqual([]);

    await restoreEpisode(episode.id);
    await restoreAsset(asset.id);
    expect((await folderOf(episodeFolder))?.deletedAt).toBeNull();
    expect((await folderOf(assetFolder))?.deletedAt).toBeNull();
    expect((await prisma.version.findUniqueOrThrow({ where: { id: version.id } })).deletedBatchId).toBeNull();
    expect(await drift()).toEqual([]);
  });

  it('moves the head of a media off a trashed version and back', async () => {
    const shot = await prisma.shot.create({ data: { projectId, code: 'SH010', name: 'x' } });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id } });
    const v1 = await writeVersion('V01', { taskId: task.id });
    const v2 = await writeVersion('V02', { taskId: task.id });
    const head = async () =>
      (await prisma.media.findUniqueOrThrow({ where: { id: (await versionMedia(v1.id)) ?? 0 } }))
        .headVersionId;
    expect(await head()).toBe(v2.id);
    await softDeleteVersion(v2.id);
    expect(await head()).toBe(v1.id);
    await purgeVersion(v2.id);
    expect(await head()).toBe(v1.id);
    expect(await drift()).toEqual([]);
  });
});

describe('pipeline tree mirror — purge', () => {
  it('purging a sequence or an episode moves what V2 keeps under Shots and loses no version', async () => {
    await prisma.project.update({ where: { id: projectId }, data: { episodesEnabled: true } });
    const episode = await prisma.episode.create({ data: { projectId, code: 'EP01', name: 'one' } });
    const sq010 = await prisma.sequence.create({
      data: { projectId, episodeId: episode.id, code: 'SQ010', name: 'a' },
    });
    const sq020 = await prisma.sequence.create({
      data: { projectId, episodeId: episode.id, code: 'SQ020', name: 'b' },
    });
    const shot = await prisma.shot.create({
      data: { projectId, sequenceId: sq010.id, code: 'SH010', name: 'x' },
    });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id } });
    const version = await writeVersion('V01', { taskId: task.id });

    await purgeSequence(sq010.id);
    expect(await taskMediaPath(projectId, task.id)).toBe('Shots/SH010/comp');
    await purgeEpisode(episode.id);
    const sq020Folder = (await prisma.sequence.findUniqueOrThrow({ where: { id: sq020.id } })).folderId;
    expect(await folderPath(projectId, sq020Folder)).toBe('Shots/SQ020');
    expect((await foldersOf(projectId)).some((f) => f.name === 'EP01')).toBe(false);
    expect(await prisma.version.findUnique({ where: { id: version.id } })).not.toBeNull();
    expect(await drift()).toEqual([]);
  });

  it('purging a shot or an asset takes its folder with it', async () => {
    const comp = await department('Comp');
    const shot = await prisma.shot.create({ data: { projectId, code: 'SH010', name: 'x' } });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id, departmentId: comp } });
    const shotVersion = await writeVersion('V01', { taskId: task.id });
    const asset = await prisma.asset.create({ data: { projectId, name: 'Hero', type: 'CHARACTER' } });
    const assetVersion = await writeVersion('V01', { assetId: asset.id, departmentId: comp });

    await purgeShot(shot.id);
    await purgeAsset(asset.id);
    const names = (await foldersOf(projectId)).map((f) => f.name);
    expect(names).toEqual(['Shots', 'Assets']);
    expect(await prisma.media.count({ where: { projectId } })).toBe(0);
    // No parent column cascades any more (step 6c): the versions go with their folder's media.
    expect(await prisma.version.count({ where: { id: { in: [shotVersion.id, assetVersion.id] } } })).toBe(0);
    expect(await drift()).toEqual([]);
  });

  it('purging a project removes its tree without tripping the mirror', async () => {
    const episode = await prisma.episode.create({ data: { projectId, code: 'EP01', name: 'one' } });
    const sequence = await prisma.sequence.create({
      data: { projectId, episodeId: episode.id, code: 'SQ010', name: 'a' },
    });
    const shot = await prisma.shot.create({
      data: { projectId, sequenceId: sequence.id, code: 'SH010', name: 'x' },
    });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id } });
    await writeVersion('V01', { taskId: task.id });
    await prisma.project.update({ where: { id: projectId }, data: { episodesEnabled: true } });

    await purgeProject(projectId);
    expect(await prisma.folder.count({ where: { projectId } })).toBe(0);
    expect(await drift()).toEqual([]);
  });
});

describe('pipeline tree mirror — whole-project writes', () => {
  it('builds the tree of a duplicated project', async () => {
    const comp = await department('Comp');
    const sequence = await prisma.sequence.create({ data: { projectId, code: 'SQ010', name: 'a' } });
    const shot = await prisma.shot.create({
      data: { projectId, sequenceId: sequence.id, code: 'SH010', name: 'x' },
    });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id, departmentId: comp } });

    const copy = await duplicateProject({ id: adminId, role: 'ADMIN' }, projectId, unique('copy'), true);
    const copiedTask = await prisma.task.findFirstOrThrow({
      where: { shot: { projectId: copy.id }, name: 'comp' },
    });
    expect(copiedTask.id).not.toBe(task.id);
    // V2's duplication does not copy a task's department; the mirror follows what was written.
    expect(copiedTask.departmentId).toBeNull();
    expect(await taskMediaPath(copy.id, copiedTask.id)).toBe('Shots/SQ010/SH010/comp');
    expect(await drift()).toEqual([]);
  });
});
