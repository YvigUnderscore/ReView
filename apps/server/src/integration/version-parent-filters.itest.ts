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
import { resolveVersionStack, type VersionParentInput } from '../lib/versionStack.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * Phase 2b steps 5 and 6c: the Prisma filters of `lib/versionParent.ts` (read through media and
 * folders) select exactly the versions written under each parent. V2's `Version.taskId` /
 * `Version.assetId` are gone, so the expected parent is the one each version was written under,
 * recorded here. Covers a shot task, a task without a department, an asset's own versions in
 * `main` and in a department's `main`, an asset task, and an asset without versions.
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

/** Each version written, with the parent it was written under (and the shot of a shot task). */
const written: {
  id: number;
  taskId: number | null;
  assetId: number | null;
  shotId: number | null;
  taskAssetId: number | null;
}[] = [];

const sorted = (rows: { id: number }[]) => rows.map((r) => r.id).sort((a, b) => a - b);
const expectedIds = (keep: (row: (typeof written)[number]) => boolean) =>
  written
    .filter(keep)
    .map((r) => r.id)
    .sort((a, b) => a - b);

async function writeVersion(
  name: string,
  parent: VersionParentInput,
  shotId: number | null,
  taskAssetId: number | null,
) {
  const version = await prisma.$transaction(async (tx) =>
    tx.version.create({ data: { name, mediaId: await resolveVersionStack(tx, parent) } }),
  );
  written.push({
    id: version.id,
    taskId: parent.taskId ?? null,
    assetId: parent.assetId ?? null,
    shotId,
    taskAssetId,
  });
}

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
    for (const name of ['V01', 'V02']) await writeVersion(name, { taskId: withDept.id }, shot.id, null);
    await writeVersion('V01', { taskId: loose.id }, shot.id, null);
  }

  const chair = await prisma.asset.create({ data: { projectId, name: unique('Chair'), type: 'PROP' } });
  const lamp = await prisma.asset.create({ data: { projectId, name: unique('Lamp'), type: 'PROP' } });
  const empty = await prisma.asset.create({ data: { projectId, name: unique('Empty'), type: 'PROP' } });
  ids.assets.push(chair.id, lamp.id, empty.id);
  await writeVersion('V01', { assetId: chair.id }, null, null);
  await writeVersion('V02', { assetId: chair.id, departmentId: comp }, null, null);
  await writeVersion('V01', { assetId: lamp.id, departmentId: comp }, null, null);
  const chairTask = await prisma.task.create({ data: { name: 'model', assetId: chair.id } });
  ids.assetTasks.push(chairTask.id);
  await writeVersion('V01', { taskId: chairTask.id }, null, chair.id);
});

describe('version parent filters select the versions written under each parent', () => {
  it('versions of a task', async () => {
    for (const id of [...ids.shotTasks, ...ids.assetTasks]) {
      const viaTree = await prisma.version.findMany({ where: versionTaskIs({ id }), select: { id: true } });
      const expected = expectedIds((r) => r.taskId === id);
      expect(expected.length).toBeGreaterThan(0);
      expect(sorted(viaTree)).toEqual(expected);
    }
  });

  it('versions of the tasks of a shot', async () => {
    for (const shotId of ids.shots) {
      const viaTree = await prisma.version.findMany({
        where: versionTaskIs({ shotId }),
        select: { id: true },
      });
      expect(sorted(viaTree)).toEqual(expectedIds((r) => r.shotId === shotId));
    }
  });

  it("an asset's own versions, and everything under it", async () => {
    for (const id of ids.assets) {
      const own = await prisma.version.findMany({ where: versionOwnAssetIs({ id }), select: { id: true } });
      expect(sorted(own)).toEqual(expectedIds((r) => r.assetId === id));
      const under = await prisma.version.findMany({
        where: versionUnderAssetIs({ id }),
        select: { id: true },
      });
      expect(sorted(under)).toEqual(expectedIds((r) => r.assetId === id || r.taskAssetId === id));
    }
  });

  it('filters by a list of parents', async () => {
    const viaTree = await prisma.version.findMany({
      where: versionOwnAssetIs({ id: { in: ids.assets } }),
      select: { id: true },
    });
    const expected = expectedIds((r) => r.assetId !== null && ids.assets.includes(r.assetId));
    expect(expected).toHaveLength(3);
    expect(sorted(viaTree)).toEqual(expected);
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

  it("reads each version's parent as it was written", async () => {
    const rows = await prisma.version.findMany({
      where: { stack: { is: { projectId } } },
      select: { id: true, ...versionParentSelect({ id: true }, { id: true }) },
    });
    expect(rows).toHaveLength(written.length);
    for (const row of rows) {
      const { task, asset } = versionParent(row);
      const expected = written.find((r) => r.id === row.id);
      expect({ id: row.id, taskId: task?.id ?? null, assetId: asset?.id ?? null }).toEqual({
        id: row.id,
        taskId: expected?.taskId,
        assetId: expected?.assetId,
      });
    }
  });
});
