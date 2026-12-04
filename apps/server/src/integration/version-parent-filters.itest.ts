// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import {
  assetHasOwnVersion,
  taskHasVersion,
  versionOwnAssetIs,
  versionParent,
  versionParentSelect,
  versionTaskIs,
  versionUnderAssetIs,
} from '../lib/versionParent.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * Phase 2b step 5: the Prisma filters of `lib/versionParent.ts` (read through media and folders)
 * must select exactly what V2's `Version.taskId` / `Version.assetId` select, on a pipeline built
 * the V2 way (the mirror triggers file it into the tree). Covers a shot task, a task without a
 * department, an asset's own versions in `main` and in a department's `main`, an asset task, and
 * an asset without versions.
 */

const suffix = String(Date.now());
let serial = 0;
const unique = (base: string) => `${base}-${suffix}-${String(++serial)}`;

let projectId = 0;
const ids = {
  shotTasks: [] as number[],
  assetTasks: [] as number[],
  assets: [] as number[],
  shots: [] as number[],
};

const sorted = (rows: { id: number }[]) => rows.map((r) => r.id).sort((a, b) => a - b);

beforeAll(async () => {
  await loginAdmin(await createApp({ rateLimit: false }));
  const studioId = (await prisma.studio.findFirstOrThrow()).id;
  projectId = (
    await prisma.project.create({
      data: { studioId, name: unique('itest-parent'), slug: unique('itest-parent') },
    })
  ).id;
  const comp = (
    await prisma.department.create({ data: { studioId, projectId, key: unique('comp'), name: 'Comp' } })
  ).id;

  const sequence = await prisma.sequence.create({ data: { projectId, code: 'SQ010', name: 'a' } });
  for (const code of ['SH010', 'SH020']) {
    const shot = await prisma.shot.create({ data: { projectId, sequenceId: sequence.id, code, name: code } });
    ids.shots.push(shot.id);
    const withDept = await prisma.task.create({
      data: { name: 'comp', shotId: shot.id, departmentId: comp },
    });
    const loose = await prisma.task.create({ data: { name: 'layout', shotId: shot.id } });
    ids.shotTasks.push(withDept.id, loose.id);
    for (const name of ['V01', 'V02']) await prisma.version.create({ data: { name, taskId: withDept.id } });
    await prisma.version.create({ data: { name: 'V01', taskId: loose.id } });
  }

  const chair = await prisma.asset.create({ data: { projectId, name: unique('Chair'), type: 'PROP' } });
  const lamp = await prisma.asset.create({ data: { projectId, name: unique('Lamp'), type: 'PROP' } });
  const empty = await prisma.asset.create({ data: { projectId, name: unique('Empty'), type: 'PROP' } });
  ids.assets.push(chair.id, lamp.id, empty.id);
  await prisma.version.create({ data: { name: 'V01', assetId: chair.id } });
  await prisma.version.create({ data: { name: 'V02', assetId: chair.id, departmentId: comp } });
  await prisma.version.create({ data: { name: 'V01', assetId: lamp.id, departmentId: comp } });
  const chairTask = await prisma.task.create({ data: { name: 'model', assetId: chair.id } });
  ids.assetTasks.push(chairTask.id);
  await prisma.version.create({ data: { name: 'V01', taskId: chairTask.id } });
});

describe('version parent filters agree with the V2 columns', () => {
  it('versions of a task', async () => {
    for (const id of [...ids.shotTasks, ...ids.assetTasks]) {
      const viaTree = await prisma.version.findMany({ where: versionTaskIs({ id }), select: { id: true } });
      const viaColumn = await prisma.version.findMany({ where: { taskId: id }, select: { id: true } });
      expect(viaColumn.length).toBeGreaterThan(0);
      expect(sorted(viaTree)).toEqual(sorted(viaColumn));
    }
  });

  it('versions of the tasks of a shot', async () => {
    for (const shotId of ids.shots) {
      const viaTree = await prisma.version.findMany({
        where: versionTaskIs({ shotId }),
        select: { id: true },
      });
      const viaColumn = await prisma.version.findMany({ where: { task: { shotId } }, select: { id: true } });
      expect(sorted(viaTree)).toEqual(sorted(viaColumn));
    }
  });

  it("an asset's own versions, and everything under it", async () => {
    for (const id of ids.assets) {
      const own = await prisma.version.findMany({ where: versionOwnAssetIs({ id }), select: { id: true } });
      const ownColumn = await prisma.version.findMany({ where: { assetId: id }, select: { id: true } });
      expect(sorted(own)).toEqual(sorted(ownColumn));
      const under = await prisma.version.findMany({
        where: versionUnderAssetIs({ id }),
        select: { id: true },
      });
      const underColumn = await prisma.version.findMany({
        where: { OR: [{ assetId: id }, { task: { assetId: id } }] },
        select: { id: true },
      });
      expect(sorted(under)).toEqual(sorted(underColumn));
    }
  });

  it('filters by a list of parents', async () => {
    const viaTree = await prisma.version.findMany({
      where: versionOwnAssetIs({ id: { in: ids.assets } }),
      select: { id: true },
    });
    const viaColumn = await prisma.version.findMany({
      where: { assetId: { in: ids.assets } },
      select: { id: true },
    });
    expect(viaColumn).toHaveLength(3);
    expect(sorted(viaTree)).toEqual(sorted(viaColumn));
  });

  it('tasks and assets having a live version', async () => {
    const live = { deletedAt: null };
    const tasks = await prisma.task.findMany({
      where: { AND: [taskHasVersion(live), { id: { in: [...ids.shotTasks, ...ids.assetTasks] } }] },
      select: { id: true },
    });
    expect(sorted(tasks)).toEqual([...ids.shotTasks, ...ids.assetTasks].sort((a, b) => a - b));
    const assets = await prisma.asset.findMany({
      where: { AND: [assetHasOwnVersion(live), { projectId }] },
      select: { id: true },
    });
    expect(sorted(assets)).toEqual(ids.assets.slice(0, 2).sort((a, b) => a - b));
  });

  it("reads each version's parent as the columns name it", async () => {
    const rows = await prisma.version.findMany({
      where: { stack: { is: { projectId } } },
      select: { id: true, taskId: true, assetId: true, ...versionParentSelect({ id: true }, { id: true }) },
    });
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      const { task, asset } = versionParent(row);
      expect({ id: row.id, taskId: task?.id ?? null, assetId: asset?.id ?? null }).toEqual({
        id: row.id,
        taskId: row.taskId,
        assetId: row.assetId,
      });
    }
  });
});
