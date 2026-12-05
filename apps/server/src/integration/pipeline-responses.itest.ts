// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { MediaStatus } from '../generated/prisma/client.js';
import { prisma } from '../lib/prisma.js';

/**
 * Response-diff guard for phase 2b step 5 (version reads re-parented through `Media`).
 *
 * A small, fixed pipeline (sequences, shots, tasks, an asset with its own and task versions, a
 * trashed version) is built through the public API, then every read of the v1 API and of the web
 * API that shows a version's parent is called. The answers are normalised (ids aliased by order of
 * first appearance, times, URLs and the run suffix masked) and compared with the golden file
 * recorded before step 5. Any change in shape or content fails: the sweep must answer exactly as
 * V2 did.
 */
const app = await createApp({ rateLimit: false });
const suffix = Date.now().toString(36);
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
/** The smallest body the magic-bytes check accepts as a JPEG. */
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)]);

let token = '';
const ids = {
  projectId: 0,
  projectRef: '',
  shotA: 0,
  shotB: 0,
  taskAnim: 0,
  taskComp: 0,
  asset: 0,
  assetTask: 0,
  versionA1: 0,
  versionA2: 0,
  versionAsset: 0,
  versionAssetTask: 0,
  versionTrashed: 0,
  mediaFile: 0,
};

const ok = (r: request.Response, expected = 200): request.Response => {
  if (r.status !== expected)
    throw new Error(`${r.request.url}: HTTP ${String(r.status)} ${JSON.stringify(r.body)}`);
  return r;
};

beforeAll(async () => {
  const status = await request(app).get('/api/setup/status');
  if (status.body.needsSetup) {
    const r = await request(app).post('/api/setup').send({
      studioName: 'IT Studio',
      adminEmail: 'ci-admin@review.local',
      adminPassword: 'admin1234',
      adminName: 'IT Admin',
    });
    token = r.body.token;
  } else {
    for (const email of ['admin@review.local', 'it-admin@review.local', 'ci-admin@review.local']) {
      const r = await request(app).post('/api/auth/login').send({ email, password: 'admin1234' });
      if (r.status === 200) {
        token = r.body.token;
        break;
      }
    }
  }

  const project = ok(
    await request(app)
      .post('/api/projects')
      .set(auth(token))
      .send({ name: `Responses ${suffix}` }),
    201,
  );
  ids.projectId = project.body.project.id;
  ids.projectRef = project.body.project.slug;

  const publish = async (path: string, filename: string) =>
    ok(await request(app).post('/api/v1/publish').set(auth(token)).send({ path, filename, size: 1024 }), 201)
      .body;
  // File names carry the run suffix, so the search below finds this run's files only.
  const first = await publish(`${ids.projectRef}/SQ010/SH0100/anim`, `SH0100_anim_${suffix}_v001.jpg`);
  const second = await publish(`${ids.projectRef}/SQ010/SH0100/anim`, `SH0100_anim_${suffix}_v002.jpg`);
  await publish(`${ids.projectRef}/SQ010/SH0100/comp`, `SH0100_comp_${suffix}_v001.jpg`);
  const other = await publish(`${ids.projectRef}/SQ020/SH0200/anim`, `SH0200_anim_${suffix}_v001.jpg`);
  ids.versionA1 = first.version.id;
  ids.versionA2 = second.version.id;
  ids.mediaFile = second.mediaId;
  ids.versionTrashed = other.version.id;

  // One file really sent and published, so the "latest published" reads have an answer.
  const sent = await fetch(second.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': 'image/jpeg' },
    body: JPEG,
  });
  if (!sent.ok) throw new Error(`upload: HTTP ${String(sent.status)}`);
  ok(
    await request(app)
      .post(`/api/v1/publish/${String(second.mediaId)}/complete`)
      .set(auth(token))
      .send({ publish: true }),
  );

  const shots = ok(await request(app).get(`/api/v1/projects/${ids.projectRef}/shots`).set(auth(token))).body;
  const byCode = (code: string) =>
    (shots.items as { id: number; code: string }[]).find((s) => s.code === code);
  ids.shotA = byCode('SH0100')?.id ?? 0;
  ids.shotB = byCode('SH0200')?.id ?? 0;
  const tasks = ok(
    await request(app)
      .get(`/api/v1/shots/${String(ids.shotA)}/tasks`)
      .set(auth(token)),
  ).body;
  const byName = (name: string) =>
    (tasks.tasks as { id: number; name: string }[]).find((t) => t.name === name);
  ids.taskAnim = byName('anim')?.id ?? 0;
  ids.taskComp = byName('comp')?.id ?? 0;

  const asset = ok(
    await request(app)
      .post('/api/assets')
      .set(auth(token))
      .send({ projectId: ids.projectId, name: 'Hero', type: 'CHARACTER' }),
    201,
  );
  ids.asset = asset.body.asset.id;
  const assetTask = ok(
    await request(app)
      .post('/api/tasks')
      .set(auth(token))
      .send({ assetId: ids.asset, name: 'model', type: 'MODELING' }),
    201,
  );
  ids.assetTask = assetTask.body.task.id;
  ids.versionAsset = ok(
    await request(app).post('/api/versions').set(auth(token)).send({ assetId: ids.asset }),
    201,
  ).body.version.id;
  const assetUpload = ok(
    await request(app)
      .post('/api/media/upload-url')
      .set(auth(token))
      .send({
        versionId: ids.versionAsset,
        filename: `hero_${suffix}.jpg`,
        contentType: 'image/jpeg',
        kind: 'IMAGE',
        size: JPEG.length,
      }),
    201,
  ).body;
  const assetSent = await fetch(assetUpload.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': 'image/jpeg' },
    body: JPEG,
  });
  if (!assetSent.ok) throw new Error(`upload: HTTP ${String(assetSent.status)}`);
  ok(
    await request(app)
      .post(`/api/media/${String(assetUpload.mediaObjectId)}/finalize`)
      .set(auth(token)),
  );
  ids.versionAssetTask = ok(
    await request(app).post('/api/versions').set(auth(token)).send({ taskId: ids.assetTask }),
    201,
  ).body.version.id;

  ok(
    await request(app)
      .delete(`/api/versions/${String(ids.versionTrashed)}`)
      .set(auth(token)),
    204,
  );
  // The media worker does not run here: the two sent files are marked ready as it would.
  await prisma.mediaFile.updateMany({
    where: { id: { in: [ids.mediaFile, assetUpload.mediaObjectId] } },
    data: { status: MediaStatus.READY },
  });
});

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const ENTITY_KINDS = new Set(['episode', 'sequence', 'shot', 'asset', 'task', 'version']);
const STACK_HOLDERS = new Set(['version', 'task']);
const PEOPLE = new Set(['author', 'uploader', 'user', 'assignee', 'reviewer', 'owner', 'person', 'people']);

/** Entity type of a container property: `tasks` and `task` hold tasks; a page's `items` keep the type above. */
const typeOf = (property: string, above: string): string => {
  if (property === 'items') return above;
  if (property === 'latest') return 'version';
  return property.endsWith('s') ? property.slice(0, -1) : property;
};

/**
 * Replaces what changes from one run to the next, keeping everything a reader of the API relies on.
 * Ids become aliases numbered per entity type by first appearance (`<task#2>`): the type comes from
 * the key (`taskId`) or from the property holding the object (`task.id`, `tasks[].id`), so a
 * version answering with another task's id shows a different alias, whatever the numbers were.
 */
const normalise = (recorded: Record<string, { status: number; body: unknown; type: string }>): unknown => {
  const aliases = new Map<string, string>();
  const counts = new Map<string, number>();
  const alias = (type: string, value: number) => {
    const key = `${type}:${String(value)}`;
    if (!aliases.has(key)) {
      const next = (counts.get(type) ?? 0) + 1;
      counts.set(type, next);
      aliases.set(key, `<${type}#${String(next)}>`);
    }
    return aliases.get(key);
  };
  const walk = (value: unknown, key: string, type: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => walk(item, key, type));
    if (value !== null && typeof value === 'object') {
      // A polymorphic link (`parent: { kind: 'asset', id }`) says its own type.
      const kind = (value as { kind?: unknown }).kind;
      const own = typeof kind === 'string' && ENTITY_KINDS.has(kind) ? kind : type;
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [
          k,
          walk(v, k, v !== null && typeof v === 'object' ? typeOf(k, own) : own),
        ]),
      );
    }
    if (typeof value === 'number' && key === 'id') return alias(type, value);
    // The admin account differs by machine (whichever setup ran first): people keep their alias only.
    if (typeof value === 'string' && PEOPLE.has(type) && (key === 'name' || key === 'email'))
      return '<person>';
    // On a version or task row, `mediaId` is its stack (`Media`), not a file (`MediaFile`, `media` elsewhere).
    if (typeof value === 'number' && key === 'mediaId' && STACK_HOLDERS.has(type))
      return alias('stack', value);
    if (typeof value === 'number' && key.endsWith('Id')) return alias(key.slice(0, -2), value);
    if (typeof value === 'string') {
      if (ISO_TIME.test(value)) return '<time>';
      if (/^https?:\/\//.test(value)) return '<url>';
      return value.split(suffix).join('<suffix>');
    }
    return value;
  };
  return Object.fromEntries(
    Object.entries(recorded).map(([name, { status, body, type }]) => [
      name,
      { status, body: walk(body, '', type) },
    ]),
  );
};

/** The reads whose answers carry a version's parent, in a fixed order. */
const reads = (): [string, string, string][] => {
  const p = ids.projectRef;
  return [
    ['v1 project', `/api/v1/projects/${p}`, 'project'],
    ['v1 project shots', `/api/v1/projects/${p}/shots`, 'shot'],
    ['v1 project assets', `/api/v1/projects/${p}/assets`, 'asset'],
    ['v1 project tasks', `/api/v1/projects/${p}/tasks`, 'task'],
    ['v1 project versions', `/api/v1/projects/${p}/versions`, 'version'],
    ['v1 shot', `/api/v1/shots/${String(ids.shotA)}`, 'shot'],
    ['v1 asset', `/api/v1/assets/${String(ids.asset)}`, 'asset'],
    ['v1 shot tasks', `/api/v1/shots/${String(ids.shotA)}/tasks`, 'task'],
    ['v1 asset tasks', `/api/v1/assets/${String(ids.asset)}/tasks`, 'task'],
    ['v1 task', `/api/v1/tasks/${String(ids.taskAnim)}`, 'task'],
    ['v1 task versions', `/api/v1/tasks/${String(ids.taskAnim)}/versions`, 'version'],
    ['v1 task latest', `/api/v1/tasks/${String(ids.taskAnim)}/versions/latest?published=false`, 'version'],
    ['v1 version', `/api/v1/versions/${String(ids.versionA2)}`, 'version'],
    ['v1 asset version', `/api/v1/versions/${String(ids.versionAsset)}`, 'version'],
    ['v1 version media', `/api/v1/versions/${String(ids.versionA2)}/media`, 'media'],
    ['v1 media', `/api/v1/media/${String(ids.mediaFile)}`, 'media'],
    ['v1 latest by shot', `/api/v1/latest?path=${p}/SQ010/SH0100&published=false`, 'version'],
    ['v1 latest by task path', `/api/v1/latest?path=${p}/SQ010/SH0100/anim&published=false`, 'version'],
    ['v1 resolve', `/api/v1/resolve?path=${p}/SQ010/SH0100/anim/V02`, 'resolved'],
    ['v1 version comments', `/api/v1/versions/${String(ids.versionA2)}/comments`, 'comment'],
    ['v1 version reviewers', `/api/v1/versions/${String(ids.versionA2)}/reviewers`, 'reviewer'],
    ['v1 version decisions', `/api/v1/versions/${String(ids.versionA2)}/decisions`, 'decision'],
    ['web task versions', `/api/versions?taskId=${String(ids.taskAnim)}`, 'version'],
    ['web asset versions', `/api/versions?assetId=${String(ids.asset)}`, 'version'],
    ['web asset task versions', `/api/versions?taskId=${String(ids.assetTask)}`, 'version'],
    ['web version', `/api/versions/${String(ids.versionA2)}`, 'version'],
    ['web asset version', `/api/versions/${String(ids.versionAsset)}`, 'version'],
    ['web shot', `/api/shots/${String(ids.shotA)}`, 'shot'],
    ['web shot tree', `/api/shots/${String(ids.shotA)}/tree`, 'shot'],
    ['web shot latest', `/api/shots/${String(ids.shotA)}/latest`, 'version'],
    ['web asset', `/api/assets/${String(ids.asset)}`, 'asset'],
    ['web asset tree', `/api/assets/${String(ids.asset)}/tree`, 'asset'],
    ['web asset latest', `/api/assets/${String(ids.asset)}/latest`, 'version'],
    ['web task', `/api/tasks/${String(ids.taskAnim)}`, 'task'],
    ['web search', `/api/search?q=${suffix}`, 'result'],
  ];
};

describe('pipeline responses — identical before and after the step 5 sweep', () => {
  it('answers every read as recorded', async () => {
    const recorded: Record<string, { status: number; body: unknown; type: string }> = {};
    for (const [name, url, type] of reads()) {
      const r = await request(app).get(url).set(auth(token));
      recorded[name] = { status: r.status, body: r.body, type };
    }
    await expect(`${JSON.stringify(normalise(recorded), null, 2)}\n`).toMatchFileSnapshot(
      './__golden__/pipeline-responses.json',
    );
  });
});
