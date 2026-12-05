// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { ignoreFailure } from '../lib/ignoreFailure.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { MediaKind, MediaStatus, TaskType, VersionStatus } from '../generated/prisma/client.js';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import { resolveVersionStack } from '../lib/versionStack.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * Automatic edit and asset space (Phase 45): integration.
 *
 * The test data reproduces the situation that motivated the feature: a shot published at two steps
 * of the pipeline (the most recent not being the most advanced), a shot with a single step, a shot
 * with nothing, and a shot cut in the edit.
 */
const app = await createApp({ rateLimit: false });
let token = '';
let projectId = 0;
let sequenceId = 0;
let assetId = 0;
const shots: Record<string, number> = {};

/** Creates a task, its published version and a visible media at the requested step. */
async function publish(parent: { shotId?: number; assetId?: number }, department: string, name: string) {
  const type = department === 'ANIMATION' ? TaskType.ANIMATION : TaskType.COMPOSITING;
  const task = await prisma.task.create({
    data: { ...parent, name: department.toLowerCase(), type, department },
  });
  const version = await prisma.$transaction(async (tx) =>
    tx.version.create({
      data: {
        mediaId: await resolveVersionStack(tx, { taskId: task.id }),
        name,
        status: VersionStatus.PUBLISHED,
        published: true,
      },
    }),
  );
  await prisma.mediaFile.create({
    data: {
      versionId: version.id,
      kind: MediaKind.VIDEO,
      originalName: `${name}.mp4`,
      storageKey: `itest/${version.id}.mp4`,
      mimeType: 'video/mp4',
      status: MediaStatus.READY,
      published: true,
      metadata: { duration: 2 },
    },
  });
  return version.id;
}

beforeAll(async () => {
  // Runs the studio setup when this file is the first to run (vitest reruns failed files first).
  token = await loginAdmin(app);
  const studio = await prisma.studio.findFirstOrThrow();
  const suffix = Date.now();
  const project = await prisma.project.create({
    data: { studioId: studio.id, name: `itest-timeline-${suffix}`, slug: `itest-timeline-${suffix}` },
  });
  projectId = project.id;
  const sequence = await prisma.sequence.create({
    data: { projectId, code: 'SQ010', name: 'Séquence', order: 0 },
  });
  sequenceId = sequence.id;

  const makeShot = async (code: string, order: number, omitted = false, frames?: [number, number]) => {
    const shot = await prisma.shot.create({
      data: {
        projectId,
        sequenceId,
        code,
        name: code,
        order,
        omitted,
        startFrame: frames?.[0] ?? null,
        endFrame: frames?.[1] ?? null,
      },
    });
    shots[code] = shot.id;
    return shot.id;
  };

  await makeShot('SH010', 0);
  await makeShot('SH020', 10);
  await makeShot('SH030', 20, false, [1001, 1048]);
  await makeShot('SH040', 30, true);

  // SH010: compositing first, animation AFTER: the most recent is not the most advanced.
  await publish({ shotId: shots.SH010 }, 'COMPOSITING', 'v0001');
  await publish({ shotId: shots.SH010 }, 'ANIMATION', 'v0009');
  await publish({ shotId: shots.SH020 }, 'ANIMATION', 'v0002');
  await publish({ shotId: shots.SH040 }, 'ANIMATION', 'v0003');

  const asset = await prisma.asset.create({ data: { projectId, name: `itest-asset-${suffix}` } });
  assetId = asset.id;
  await publish({ assetId }, 'COMPOSITING', 'v0004');
});

afterAll(async () => {
  if (projectId)
    await prisma.project
      .delete({ where: { id: projectId } })
      .catch(ignoreFailure('itest cleanup failed', { projectId }));
});

const auth = () => ({ Authorization: `Bearer ${token}` });

describe('montage automatique', () => {
  it('resolves the edit of a sequence on first access, without explicit creation', async () => {
    const r = await request(app)
      .get(`/api/timelines?projectId=${projectId}&sequenceId=${sequenceId}`)
      .set(auth());
    expect(r.status).toBe(200);
    expect(r.body.timeline.id).toBeGreaterThan(0);
    // Never renamed: the name stays null and the interface displays its translated label.
    expect(r.body.timeline.name).toBeNull();
  });

  it('keeps the most advanced step, not the most recent version', async () => {
    const r = await request(app)
      .get(`/api/timelines?projectId=${projectId}&sequenceId=${sequenceId}`)
      .set(auth());
    const clip = r.body.timeline.items.find((it: { shotCode: string }) => it.shotCode === 'SH010');
    expect(clip.versionName).toBe('v0001');
    expect(clip.department).toBe('COMPOSITING');
  });

  it('holds the place of shots without media and skips the omitted shots', async () => {
    const r = await request(app)
      .get(`/api/timelines?projectId=${projectId}&sequenceId=${sequenceId}`)
      .set(auth());
    const codes = r.body.timeline.items.map((it: { shotCode: string }) => it.shotCode);
    expect(codes).toEqual(['SH010', 'SH020', 'SH030']);
    const gap = r.body.timeline.items[2];
    expect(gap.placeholder).toBe(true);
    expect(gap.duration).toBe(2); // 48 frames at 24 fps
    expect(r.body.timeline.gapCount).toBe(1);
    expect(r.body.timeline.totalDuration).toBe(6);
  });

  it('targets a specific step and falls back upstream if needed', async () => {
    const list = await request(app)
      .get(`/api/timelines?projectId=${projectId}&sequenceId=${sequenceId}`)
      .set(auth());
    const id = list.body.timeline.id;
    const r = await request(app)
      .patch(`/api/timelines/${id}`)
      .set(auth())
      .send({ department: 'ANIMATION', name: 'Montage test' });
    expect(r.status).toBe(200);
    const clip = r.body.timeline.items.find((it: { shotCode: string }) => it.shotCode === 'SH010');
    expect(clip.versionName).toBe('v0009');
    expect(r.body.timeline.name).toBe('Montage test');
  });

  it('freezes a revision then shows the gap with the previous one', async () => {
    const list = await request(app)
      .get(`/api/timelines?projectId=${projectId}&sequenceId=${sequenceId}`)
      .set(auth());
    const id = list.body.timeline.id;
    const first = await request(app).post(`/api/timelines/${id}/snapshots`).set(auth()).send({});
    expect(first.status).toBe(201);
    expect(first.body.snapshot.items).toHaveLength(3);

    await request(app).patch(`/api/timelines/${id}`).set(auth()).send({ department: null });
    const second = await request(app).post(`/api/timelines/${id}/snapshots`).set(auth()).send({});
    const revision = second.body.snapshot.revision;

    const diff = await request(app).get(`/api/timelines/${id}/snapshots/${revision}`).set(auth());
    expect(diff.body.diff.changed).toEqual([{ shotCode: 'SH010', from: 'v0009', to: 'v0001' }]);
    expect(diff.body.diff.added).toEqual([]);
    expect(diff.body.diff.removed).toEqual([]);
  });

  it('chains all the sequences in the edit of the project', async () => {
    const r = await request(app).get(`/api/timelines?projectId=${projectId}`).set(auth());
    expect(r.status).toBe(200);
    expect(r.body.timeline.sequenceId).toBeNull();
    expect(r.body.timeline.items).toHaveLength(3);
  });

  it('refuses an edit of a project we have no access to', async () => {
    const r = await request(app).get(`/api/timelines?projectId=${projectId}`);
    expect(r.status).toBe(401);
  });
});

describe('espace asset', () => {
  it('returns the published versions UNDER a task, previously invisible', async () => {
    const r = await request(app).get(`/api/assets/${assetId}/tree`).set(auth());
    expect(r.status).toBe(200);
    const group = r.body.groups.find((g: { key: string | null }) => g.key === 'COMPOSITING');
    expect(group.items[0].versions[0].name).toBe('v0004');
  });

  it('designates the most advanced version as the latest version', async () => {
    const r = await request(app).get(`/api/assets/${assetId}/latest`).set(auth());
    expect(r.status).toBe(200);
    expect(r.body.latest.versionName).toBe('v0004');
    expect(r.body.latest.department).toBe('COMPOSITING');
  });

  it('answers 404 for an asset with no published version', async () => {
    const empty = await prisma.asset.create({ data: { projectId, name: `vide-${Date.now()}` } });
    const r = await request(app).get(`/api/assets/${empty.id}/latest`).set(auth());
    expect(r.status).toBe(404);
  });
});
