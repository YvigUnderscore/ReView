// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { kyselyOnTransaction, readEvents, restoreMedia, trashMedia } from '@review/core-server';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import type { CoreDatabase } from '../operations/core-transaction.js';
import { eventLogTransaction } from '../operations/host.js';
import { buildRbacFixture, type RbacFixture } from './rbacFixture.js';

/**
 * The core tree's folder and media operations (phase 2b step 3), end to end through their generated
 * REST routes: answers, refusals, the event of each write, trash batches, and the refusal of what the
 * V2 pipeline owns.
 */

const app = await createApp({ rateLimit: false });
let fixture: RbacFixture;

beforeAll(async () => {
  fixture = await buildRbacFixture(app);
});

type Actor = keyof RbacFixture['tokens'];
const auth = (actor: Actor) => ({ Authorization: `Bearer ${fixture.tokens[actor]}` });

const post = (actor: Actor, url: string, body: object = {}) =>
  request(app).post(url).set(auth(actor)).send(body);
const patch = (actor: Actor, url: string, body: object) =>
  request(app).patch(url).set(auth(actor)).send(body);
const del = (actor: Actor, url: string) => request(app).delete(url).set(auth(actor));

let counter = 0;
/** A name no other test of this run uses. */
const unique = (label: string) => `${label}-${String(Date.now())}-${String((counter += 1))}`;

interface FolderBody {
  id: number;
  parentId: number | null;
  path: string;
  name: string;
  order: number;
  deletedAt: string | null;
}

const createFolder = async (name: string, parentId: number | null = null, projectId = fixture.projectA) => {
  const response = await post('admin', '/api/folders', { projectId, parentId, name });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.folder as FolderBody;
};

const createMedia = async (folderId: number, name: string) => {
  const response = await post('admin', '/api/stacks', { folderId, name });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.media as { id: number; folderId: number; name: string; deletedAt: string | null };
};

const pathOf = async (id: number) => {
  const rows = await prisma.$queryRaw<
    { path: string }[]
  >`select path::text as path from folder where id = ${id}`;
  return rows[0]?.path;
};

const eventsFor = (operationId: string, key: string, id: number) =>
  eventLogTransaction(prisma)(async (db) =>
    (await readEvents(db, 0n, 1_000_000)).filter(
      (event) => event.operationId === operationId && (event.payload as Record<string, unknown>)[key] === id,
    ),
  );

const folderState = (id: number) =>
  prisma.folder.findUniqueOrThrow({ where: { id }, select: { deletedAt: true, deletedBatchId: true } });

describe('folder.create — POST /api/folders', () => {
  it('creates a top folder and a subfolder, appended in order, with the event and its actor', async () => {
    const top = await createFolder(unique('Top'));
    expect(top).toMatchObject({ parentId: null, path: String(top.id), deletedAt: null });
    const first = await createFolder('first', top.id);
    const second = await createFolder('second', top.id);
    expect(first.path).toBe(`${String(top.id)}.${String(first.id)}`);
    expect(second.order).toBe(first.order + 1);

    const events = await eventsFor('folder.create', 'folderId', first.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'folder.created',
      actorUserId: fixture.userIds.admin,
      payload: { folderId: first.id, projectId: fixture.projectA, parentId: top.id, name: 'first' },
    });
  });

  it('trims the name, and refuses a taken one whatever its case', async () => {
    const top = await createFolder(unique('Names'));
    const shot = await createFolder('  SH010  ', top.id);
    expect(shot.name).toBe('SH010');
    const taken = await post('admin', '/api/folders', {
      projectId: fixture.projectA,
      parentId: top.id,
      name: 'sh010',
    });
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({ code: 'NAME_TAKEN', name: 'sh010' });
  });

  it('refuses a name with a path separator, or empty once trimmed', async () => {
    for (const name of ['a/b', 'a\\b', '   ', 'x'.repeat(256)]) {
      const response = await post('admin', '/api/folders', { projectId: fixture.projectA, name });
      expect(response.status, name).toBe(400);
      expect(response.body.code).toBe('VALIDATION_FAILED');
    }
  });

  it('answers 404 for a parent of another project, without saying it exists', async () => {
    const elsewhere = await createFolder(unique('Elsewhere'), null, fixture.projectB);
    const response = await post('admin', '/api/folders', {
      projectId: fixture.projectA,
      parentId: elsewhere.id,
      name: 'stray',
    });
    expect(response.status).toBe(404);
  });

  it('is a supervisor action: a contributor is refused, a non-member learns nothing', async () => {
    const asArtist = await post('artist', '/api/folders', {
      projectId: fixture.projectA,
      name: unique('no'),
    });
    expect(asArtist.status).toBe(403);
    const asOutsider = await post('outsider', '/api/folders', {
      projectId: fixture.projectA,
      name: unique('no'),
    });
    expect([403, 404]).toContain(asOutsider.status);
  });
});

describe('folder.rename — PATCH /api/folders/:id', () => {
  it('renames, allows a change of case only, and writes no event when nothing changes', async () => {
    const top = await createFolder(unique('Rename'));
    const renamed = await patch('admin', `/api/folders/${String(top.id)}`, { name: 'Renamed' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.folder.name).toBe('Renamed');
    expect((await patch('admin', `/api/folders/${String(top.id)}`, { name: 'RENAMED' })).status).toBe(200);
    expect((await patch('admin', `/api/folders/${String(top.id)}`, { name: 'RENAMED' })).status).toBe(200);
    const events = await eventsFor('folder.rename', 'folderId', top.id);
    expect(events.map((event) => (event.payload as { name: string }).name)).toEqual(['Renamed', 'RENAMED']);
  });

  it('refuses a name a sibling holds, and a trashed folder', async () => {
    const top = await createFolder(unique('Siblings'));
    await createFolder('a', top.id);
    const b = await createFolder('b', top.id);
    const taken = await patch('admin', `/api/folders/${String(b.id)}`, { name: 'A' });
    expect(taken.status).toBe(409);
    expect((await del('admin', `/api/folders/${String(b.id)}`)).status).toBe(200);
    expect((await patch('admin', `/api/folders/${String(b.id)}`, { name: 'c' })).status).toBe(404);
  });
});

describe('folder.move — POST /api/folders/:id/move', () => {
  it('moves a subtree, rewrites every path under it, and moves back to the top', async () => {
    const a = await createFolder(unique('A'));
    const b = await createFolder(unique('B'));
    const child = await createFolder('child', a.id);
    const grandchild = await createFolder('grandchild', child.id);

    const moved = await post('admin', `/api/folders/${String(child.id)}/move`, { parentId: b.id });
    expect(moved.status).toBe(200);
    expect(moved.body.folder.path).toBe(`${String(b.id)}.${String(child.id)}`);
    expect(await pathOf(grandchild.id)).toBe(`${String(b.id)}.${String(child.id)}.${String(grandchild.id)}`);

    const toTop = await post('admin', `/api/folders/${String(child.id)}/move`, { parentId: null });
    expect(toTop.body.folder.path).toBe(String(child.id));
    expect(await pathOf(grandchild.id)).toBe(`${String(child.id)}.${String(grandchild.id)}`);

    const events = await eventsFor('folder.move', 'folderId', child.id);
    expect(events.map((event) => event.payload)).toEqual([
      expect.objectContaining({ parentId: b.id, previousParentId: a.id }),
      expect.objectContaining({ parentId: null, previousParentId: b.id }),
    ]);
  });

  it('refuses a move into itself or its subtree, and past 32 levels', async () => {
    const top = await createFolder(unique('Cycle'));
    const child = await createFolder('child', top.id);
    for (const parentId of [top.id, child.id]) {
      const response = await post('admin', `/api/folders/${String(top.id)}/move`, { parentId });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('MOVE_INTO_SUBTREE');
    }

    // A chain 31 levels deep, then a two-level folder moved under its bottom: 33 levels.
    let parentId: number | null = null;
    for (let level = 1; level <= 31; level += 1) {
      parentId = (await createFolder(level === 1 ? unique('Deep') : `level-${String(level)}`, parentId)).id;
    }
    const pair = await createFolder(unique('Pair'));
    await createFolder('inner', pair.id);
    const tooDeep = await post('admin', `/api/folders/${String(pair.id)}/move`, { parentId });
    expect(tooDeep.status).toBe(409);
    expect(tooDeep.body.code).toBe('TREE_TOO_DEEP');
  });

  it('refuses a destination of another project (404) and a name taken there (409)', async () => {
    const source = await createFolder(unique('Mover'));
    const elsewhere = await createFolder(unique('There'), null, fixture.projectB);
    const crossProject = await post('admin', `/api/folders/${String(source.id)}/move`, {
      parentId: elsewhere.id,
    });
    expect(crossProject.status).toBe(404);

    const destination = await createFolder(unique('Destination'));
    await createFolder(source.name.toUpperCase(), destination.id);
    const taken = await post('admin', `/api/folders/${String(source.id)}/move`, { parentId: destination.id });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('NAME_TAKEN');
  });

  // A into a child of B while B moves into A: each passes its checks alone, together they make a
  // cycle. The second must see the first and answer a clean 409.
  it('keeps the tree acyclic when two crossing moves race', async () => {
    for (let round = 0; round < 5; round += 1) {
      const a = await createFolder(unique('RaceA'));
      const b = await createFolder(unique('RaceB'));
      const c = await createFolder('child', b.id);
      const answers = await Promise.all([
        post('admin', `/api/folders/${String(a.id)}/move`, { parentId: c.id }),
        post('admin', `/api/folders/${String(b.id)}/move`, { parentId: a.id }),
      ]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      const paths = [await pathOf(a.id), await pathOf(b.id)];
      expect(paths.filter((path) => path?.split('.').length === 1)).toHaveLength(1);
    }
  });
});

describe('folder.delete and folder.restore — trash batches', () => {
  it('trashes a subtree as one batch; a part trashed before keeps its own batch', async () => {
    const top = await createFolder(unique('Trash'));
    const kept = await createFolder('kept', top.id);
    const earlier = await createFolder('earlier', top.id);
    const media = await createMedia(kept.id, 'clip');

    const first = await del('admin', `/api/folders/${String(earlier.id)}`);
    expect(first.status).toBe(200);
    const earlierBatch = first.body.batchId as string;

    const trashed = await del('admin', `/api/folders/${String(top.id)}`);
    expect(trashed.status).toBe(200);
    expect(trashed.body.folderIds.sort()).toEqual([top.id, kept.id].sort());
    expect(trashed.body.mediaIds).toEqual([media.id]);
    expect((await folderState(earlier.id)).deletedBatchId).toBe(earlierBatch);

    const restored = await post('admin', `/api/folders/${String(top.id)}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.batchId).toBe(trashed.body.batchId);
    expect((await folderState(kept.id)).deletedAt).toBeNull();
    expect((await prisma.media.findUniqueOrThrow({ where: { id: media.id } })).deletedAt).toBeNull();
    // Trashed on its own before: still in the trash.
    expect((await folderState(earlier.id)).deletedBatchId).toBe(earlierBatch);

    const events = await eventsFor('folder.delete', 'folderId', top.id);
    expect(events[0]).toMatchObject({ type: 'folder.trashed', payload: { batchId: trashed.body.batchId } });
  });

  it('restoring a child brings back its trashed ancestors alone, not their other content', async () => {
    const top = await createFolder(unique('Ancestors'));
    const left = await createFolder('left', top.id);
    const right = await createFolder('right', top.id);
    await del('admin', `/api/folders/${String(top.id)}`);

    const restored = await post('admin', `/api/folders/${String(left.id)}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.folderIds.sort()).toEqual([top.id, left.id].sort());
    expect((await folderState(top.id)).deletedAt).toBeNull();
    expect((await folderState(right.id)).deletedAt).not.toBeNull();

    expect((await post('admin', `/api/folders/${String(right.id)}/restore`)).status).toBe(200);
    expect((await post('admin', `/api/folders/${String(right.id)}/restore`)).body.code).toBe('NOT_TRASHED');
  });

  it('refuses a restore whose name was taken since', async () => {
    const top = await createFolder(unique('Taken'));
    await del('admin', `/api/folders/${String(top.id)}`);
    await createFolder(top.name);
    const restored = await post('admin', `/api/folders/${String(top.id)}/restore`);
    expect(restored.status).toBe(409);
    expect(restored.body.code).toBe('NAME_TAKEN');
  });
});

describe('media operations — /api/stacks', () => {
  it('creates a media as a contributor, renames, moves and trashes it as a supervisor', async () => {
    const top = await createFolder(unique('Stacks'));
    const other = await createFolder('other', top.id);
    const created = await post('artist', '/api/stacks', { folderId: top.id, name: 'clip' });
    expect(created.status).toBe(201);
    const id = created.body.media.id as number;
    expect(created.body.media).toMatchObject({ projectId: fixture.projectA, folderId: top.id, name: 'clip' });

    expect((await patch('artist', `/api/stacks/${String(id)}`, { name: 'nope' })).status).toBe(403);
    expect((await patch('admin', `/api/stacks/${String(id)}`, { name: 'Clip' })).body.media.name).toBe(
      'Clip',
    );
    const moved = await post('admin', `/api/stacks/${String(id)}/move`, { folderId: other.id });
    expect(moved.body.media.folderId).toBe(other.id);

    const trashed = await del('admin', `/api/stacks/${String(id)}`);
    expect(trashed.status).toBe(200);
    expect(trashed.body.mediaIds).toEqual([id]);
    const restored = await post('admin', `/api/stacks/${String(id)}/restore`);
    expect(restored.body.media.deletedAt).toBeNull();

    const types = await Promise.all(
      ['media.create', 'media.rename', 'media.move', 'media.delete', 'media.restore'].map(async (operation) =>
        (await eventsFor(operation, 'mediaId', id)).map((event) => event.type),
      ),
    );
    expect(types).toEqual([
      ['media.created'],
      ['media.renamed'],
      ['media.moved'],
      ['media.trashed'],
      ['media.restored'],
    ]);
  });

  it('refuses a taken name, a folder of another project and a trashed folder', async () => {
    const top = await createFolder(unique('MediaRules'));
    await createMedia(top.id, 'plate');
    expect((await post('admin', '/api/stacks', { folderId: top.id, name: 'PLATE' })).status).toBe(409);

    const media = await createMedia(top.id, 'comp');
    const elsewhere = await createFolder(unique('Away'), null, fixture.projectB);
    expect(
      (await post('admin', `/api/stacks/${String(media.id)}/move`, { folderId: elsewhere.id })).status,
    ).toBe(404);

    const binned = await createFolder('binned', top.id);
    await del('admin', `/api/folders/${String(binned.id)}`);
    expect((await post('admin', '/api/stacks', { folderId: binned.id, name: 'late' })).status).toBe(404);
  });

  it('restoring a media brings back its trashed folders', async () => {
    const top = await createFolder(unique('Revive'));
    const inner = await createFolder('inner', top.id);
    const media = await createMedia(inner.id, 'shot');
    await del('admin', `/api/folders/${String(top.id)}`);
    const restored = await post('admin', `/api/stacks/${String(media.id)}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.folderIds.sort()).toEqual([top.id, inner.id].sort());
  });

  it('trashes the live versions with the media and restores exactly those', async () => {
    const top = await createFolder(unique('Versions'));
    const media = await createMedia(top.id, 'stack');
    // Versions still need a task or an asset in 2b (`Version_parent_xor`, dropped in step 6), which
    // makes the media the pipeline's: the tree functions are called here without the guard. The
    // mirror puts a new version in its task's media; it is moved into this one afterwards.
    const inMedia = async (data: { deletedAt?: Date }) => {
      const version = await prisma.version.create({
        data: { taskId: fixture.taskB, name: unique('v'), ...data },
      });
      return prisma.version.update({ where: { id: version.id }, data: { mediaId: media.id } });
    };
    const live = await inMedia({});
    const gone = await inMedia({ deletedAt: new Date() });
    const inTx = <T>(work: (db: ReturnType<typeof kyselyOnTransaction<CoreDatabase>>) => Promise<T>) =>
      prisma.$transaction((tx) => work(kyselyOnTransaction<CoreDatabase>(tx)));

    const trashed = await inTx((db) => trashMedia(db, media.id));
    expect(trashed.versionIds).toEqual([live.id]);
    const restored = await inTx((db) => restoreMedia(db, media.id));
    expect(restored.versionIds).toEqual([live.id]);
    expect((await prisma.version.findUniqueOrThrow({ where: { id: gone.id } })).deletedAt).not.toBeNull();
    // Task versions belong in their task's media: these two go, so the mirror's drift probe stays clean.
    await prisma.version.deleteMany({ where: { id: { in: [live.id, gone.id] } } });
  });
});

describe('the V2 pipeline keeps its folders and media', () => {
  it('refuses to rename, move or trash a shot folder, or anything holding one', async () => {
    const shotFolder = await createFolder(unique('SH'));
    const { folderId: ownFolder } = await prisma.shot.findUniqueOrThrow({ where: { id: fixture.shotA } });
    await prisma.shot.update({ where: { id: fixture.shotA }, data: { folderId: shotFolder.id } });
    const holder = await createFolder(unique('Holder'));
    const inner = await createFolder('inner', holder.id);
    await prisma.$executeRaw`update folder set parent_id = ${inner.id} where id = ${shotFolder.id}`;

    const refusals = [
      await patch('admin', `/api/folders/${String(shotFolder.id)}`, { name: 'x' }),
      await post('admin', `/api/folders/${String(shotFolder.id)}/move`, { parentId: null }),
      await del('admin', `/api/folders/${String(holder.id)}`),
    ];
    for (const refusal of refusals) {
      expect(refusal.status).toBe(409);
      expect(refusal.body.code).toBe('PIPELINE_MANAGED');
    }
    // A folder of its own inside the shot folder is free.
    const free = await createFolder('notes', shotFolder.id);
    expect((await patch('admin', `/api/folders/${String(free.id)}`, { name: 'Notes' })).status).toBe(200);
    // Back in the folder the mirror gave it.
    await prisma.shot.update({ where: { id: fixture.shotA }, data: { folderId: ownFolder } });
  });

  it('refuses a media that holds task versions', async () => {
    const top = await createFolder(unique('TaskMedia'));
    const media = await createMedia(top.id, 'task');
    const { mediaId: ownMedia } = await prisma.version.findUniqueOrThrow({ where: { id: fixture.versionB } });
    await prisma.version.update({ where: { id: fixture.versionB }, data: { mediaId: media.id } });
    const refused = await patch('admin', `/api/stacks/${String(media.id)}`, { name: 'other' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PIPELINE_MANAGED');
    await prisma.version.update({ where: { id: fixture.versionB }, data: { mediaId: ownMedia } });
  });
});
