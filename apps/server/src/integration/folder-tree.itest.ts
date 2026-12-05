// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * The core tree's database rules (migration 20261204050000_core_folder_media): the folder path the
 * triggers keep, the moves they refuse, and the name rules. The operations that use them come
 * later in phase 2b; these rules hold for every writer, Prisma included.
 */

let projectId = 0;
let otherProjectId = 0;

const createProject = async (label: string) => {
  const studio = await prisma.studio.findFirstOrThrow();
  const slug = `itest-tree-${label}-${String(Date.now())}`;
  const project = await prisma.project.create({ data: { studioId: studio.id, name: slug, slug } });
  return project.id;
};

const folder = (name: string, parentId: number | null = null, project = projectId) =>
  prisma.folder.create({ data: { projectId: project, parentId, name } });

/** The ltree path as text (Prisma does not read the column). */
const pathOf = async (id: number) => {
  const rows = await prisma.$queryRaw<
    { path: string }[]
  >`select path::text as path from folder where id = ${id}`;
  return rows[0]?.path;
};

beforeAll(async () => {
  // On an empty database the studio does not exist until its setup has run.
  await loginAdmin(await createApp({ rateLimit: false }));
  projectId = await createProject('a');
  otherProjectId = await createProject('b');
});

describe('folder path', () => {
  it('is the chain of ids from the top folder, whatever the writer passes', async () => {
    const top = await folder('Shots');
    const sequence = await folder('SQ010', top.id);
    const shot = await folder('SH0010', sequence.id);
    expect(await pathOf(top.id)).toBe(String(top.id));
    expect(await pathOf(shot.id)).toBe(`${String(top.id)}.${String(sequence.id)}.${String(shot.id)}`);
  });

  it('rewrites the whole subtree when a folder moves, and not on a rename', async () => {
    const a = await folder('A');
    const b = await folder('B');
    const child = await folder('child', a.id);
    const grandchild = await folder('grandchild', child.id);

    await prisma.folder.update({ where: { id: child.id }, data: { name: 'renamed' } });
    expect(await pathOf(grandchild.id)).toBe(`${String(a.id)}.${String(child.id)}.${String(grandchild.id)}`);

    await prisma.folder.update({ where: { id: child.id }, data: { parentId: b.id } });
    expect(await pathOf(child.id)).toBe(`${String(b.id)}.${String(child.id)}`);
    expect(await pathOf(grandchild.id)).toBe(`${String(b.id)}.${String(child.id)}.${String(grandchild.id)}`);

    await prisma.folder.update({ where: { id: child.id }, data: { parentId: null } });
    expect(await pathOf(grandchild.id)).toBe(`${String(child.id)}.${String(grandchild.id)}`);
  });

  it('refuses a move into its own subtree', async () => {
    const parent = await folder('cycle-parent');
    const child = await folder('cycle-child', parent.id);
    await expect(
      prisma.folder.update({ where: { id: parent.id }, data: { parentId: child.id } }),
    ).rejects.toThrow(/own subtree/);
    await expect(
      prisma.folder.update({ where: { id: parent.id }, data: { parentId: parent.id } }),
    ).rejects.toThrow(/own subtree/);
  });

  it('refuses a parent in another project, and a change of project', async () => {
    const here = await folder('here');
    const there = await folder('there', null, otherProjectId);
    await expect(folder('stray', there.id)).rejects.toThrow(/another project/);
    await expect(
      prisma.folder.update({ where: { id: here.id }, data: { projectId: otherProjectId } }),
    ).rejects.toThrow(/cannot change project/);
  });

  it('stops at 32 levels, on insert and on a move that would push a subtree deeper', async () => {
    let parentId: number | null = null;
    const chain: number[] = [];
    for (let depth = 1; depth <= 32; depth += 1) {
      const created: { id: number } = await folder(`deep-${String(depth)}`, parentId);
      chain.push(created.id);
      parentId = created.id;
    }
    await expect(folder('deep-33', parentId)).rejects.toThrow(/deeper than 32/);

    const branch = await folder('branch');
    await folder('leaf', branch.id);
    const level31 = chain[30];
    if (level31 === undefined) throw new Error('chain too short');
    await expect(
      prisma.folder.update({ where: { id: branch.id }, data: { parentId: level31 } }),
    ).rejects.toThrow(/deeper than 32/);
  });
});

describe('names', () => {
  it('are unique among live siblings, case-insensitive, and free again once trashed', async () => {
    const parent = await folder('names');
    const first = await folder('Comp', parent.id);
    await expect(folder('comp', parent.id)).rejects.toThrow(/folder_live_sibling_name_key|Unique constraint/);
    await folder('comp', null); // another parent: allowed

    await prisma.folder.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    await expect(folder('COMP', parent.id)).resolves.toMatchObject({ name: 'COMP' });
  });

  it('refuse empty, untrimmed, too long or separator-bearing names', async () => {
    for (const name of ['', ' padded', 'a/b', 'a\\b', 'x'.repeat(256)]) {
      await expect(folder(name)).rejects.toThrow(/folder_name_check/);
    }
  });
});

describe('media', () => {
  it('takes its project from its folder and never leaves it', async () => {
    const home = await folder('media-home');
    const media = await prisma.media.create({
      data: { projectId: otherProjectId, folderId: home.id, name: 'clip' },
    });
    expect(media.projectId).toBe(projectId);

    const there = await folder('media-there', null, otherProjectId);
    await expect(
      prisma.media.update({ where: { id: media.id }, data: { folderId: there.id } }),
    ).rejects.toThrow(/another project/);
    await expect(
      prisma.media.create({ data: { projectId, folderId: home.id, name: 'CLIP' } }),
    ).rejects.toThrow(/media_live_sibling_name_key|Unique constraint/);
  });
});
