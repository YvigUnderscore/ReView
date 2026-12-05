// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import { resolveVersionStack, stackDepartmentId } from '../lib/versionStack.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * Phase 2b step 6a: V2 writes name a version's media themselves (`resolveVersionStack`) instead
 * of leaving it to the mirror trigger, which step 6c drops with `taskId` / `assetId`. The media a
 * writer picks must be the one the trigger would have picked, and the trigger must keep it (no
 * second `main` beside it).
 */

const drift = () => prisma.$queryRaw<unknown[]>`select * from pipeline_tree_drift()`;

let studioId = 0;
let projectId = 0;
const suffix = String(Date.now());
let serial = 0;
const unique = (base: string) => `${base}-${suffix}-${String(++serial)}`;

/** Creates a version the way the converted V2 writers do: stack first, in one transaction. */
const writeVersion = (
  name: string,
  parent: { taskId: number } | { assetId: number; departmentId?: number | null },
) =>
  prisma.$transaction(async (tx) =>
    tx.version.create({
      data: { name, mediaId: await resolveVersionStack(tx, parent) },
    }),
  );

const mainMediaCount = async (assetId: number) => {
  const asset = await prisma.asset.findUniqueOrThrow({ where: { id: assetId } });
  const rows = await prisma.$queryRaw<{ count: bigint }[]>`
    with recursive under as (
      select id from folder where id = ${asset.folderId}
      union all select f.id from folder f join under u on f.parent_id = u.id)
    select count(*) from media m join under u on m.folder_id = u.id where m.name like 'main%'`;
  return Number(rows[0]?.count ?? 0);
};

beforeAll(async () => {
  await loginAdmin(await createApp({ rateLimit: false }));
  studioId = (await prisma.studio.findFirstOrThrow()).id;
});

beforeEach(async () => {
  projectId = (
    await prisma.project.create({
      data: { studioId, name: unique('itest-stack'), slug: unique('itest-stack') },
    })
  ).id;
});

describe('version writes name their stack (phase 2b step 6a)', () => {
  it('puts a task version in the task media', async () => {
    const shot = await prisma.shot.create({ data: { projectId, code: 'SH010', name: 'x' } });
    const task = await prisma.task.create({ data: { name: 'comp', shotId: shot.id } });
    const version = await writeVersion('V01', { taskId: task.id });

    const media = await prisma.task.findUniqueOrThrow({ where: { id: task.id }, select: { mediaId: true } });
    expect(version.mediaId).toBe(media.mediaId);
    expect(await drift()).toEqual([]);
  });

  it('makes one `main` per asset and department, shared by the versions written there', async () => {
    const comp = (
      await prisma.department.create({ data: { studioId, projectId, key: unique('comp'), name: 'Comp' } })
    ).id;
    const chair = await prisma.asset.create({ data: { projectId, name: 'Chair', type: 'PROP' } });
    const first = await writeVersion('V01', { assetId: chair.id });
    const second = await writeVersion('V02', { assetId: chair.id });
    const inComp = await writeVersion('V03', { assetId: chair.id, departmentId: comp });
    const inCompAgain = await writeVersion('V04', { assetId: chair.id, departmentId: comp });

    expect(second.mediaId).toBe(first.mediaId);
    expect(inCompAgain.mediaId).toBe(inComp.mediaId);
    expect(inComp.mediaId).not.toBe(first.mediaId);
    // The trigger kept the writer's media: no empty `main (2)` beside it.
    expect(await mainMediaCount(chair.id)).toBe(2);
    expect(await drift()).toEqual([]);
  });

  it('moves a version to its new asset with the media the writer resolved', async () => {
    const chair = await prisma.asset.create({ data: { projectId, name: 'Chair', type: 'PROP' } });
    const table = await prisma.asset.create({ data: { projectId, name: 'Table', type: 'PROP' } });
    const version = await writeVersion('V01', { assetId: chair.id });

    const moved = await prisma.$transaction(async (tx) =>
      tx.version.update({
        where: { id: version.id },
        data: {
          mediaId: await resolveVersionStack(tx, { assetId: table.id }, version.mediaId),
        },
      }),
    );
    const tableMain = await writeVersion('V02', { assetId: table.id });
    expect(moved.mediaId).toBe(tableMain.mediaId);
    expect(await mainMediaCount(table.id)).toBe(1);
    expect(await drift()).toEqual([]);
  });

  it("reads an asset version's department from the folder of its stack, and rewrites it in place", async () => {
    const comp = (
      await prisma.department.create({ data: { studioId, projectId, key: unique('comp'), name: 'Comp' } })
    ).id;
    const chair = await prisma.asset.create({ data: { projectId, name: 'Chair', type: 'PROP' } });
    const inComp = await writeVersion('V01', { assetId: chair.id, departmentId: comp });
    const direct = await writeVersion('V02', { assetId: chair.id });

    const kept = await prisma.$transaction(async (tx) => {
      expect(await stackDepartmentId(tx, inComp.mediaId)).toBe(comp);
      expect(await stackDepartmentId(tx, direct.mediaId)).toBeNull();
      // What the ShotGrid sync does on a re-import: same asset, department read from the stack.
      const departmentId = await stackDepartmentId(tx, inComp.mediaId);
      return resolveVersionStack(tx, { assetId: chair.id, departmentId }, inComp.mediaId);
    });
    expect(kept).toBe(inComp.mediaId);
    expect(await mainMediaCount(chair.id)).toBe(2);
    expect(await drift()).toEqual([]);
  });
});
