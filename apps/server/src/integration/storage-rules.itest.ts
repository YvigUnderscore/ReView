// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { MediaKind, MediaStatus, Prisma, TaskType, VersionStatus } from '../generated/prisma/client.js';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import { blobStore, notInBackupIndex, purgePendingDeletions } from '../lib/blob-store/index.js';
import { isBlobNotFound } from '../lib/blob-store/port.js';
import { resolveVersionStack } from '../lib/versionStack.js';
import { handle } from '../workers/ffmpeg/mediaJob.js';
import { loginAdmin } from './rbacFixture.js';

/**
 * Storage rules of phase 3 (step 6), on the real database and S3 store:
 * - every deletion waits for the grace delay, so a backup run loses nothing it listed;
 * - the transcode keeps the camera original, and a rebuild never writes over an original or a master;
 * - a media whose file the backup left out is never signed, and its review still opens.
 *
 * The transcode tests run the worker's own job with the system `ffmpeg` on a one-second clip.
 */
const app = await createApp({ rateLimit: false });
let token = '';
let versionId = 0;
let dir = '';
let clip = '';
const HOUR_MS = 3_600_000;

const sha256 = async (key: string): Promise<string> =>
  createHash('sha256')
    .update(await blobStore.getObjectBuffer(key))
    .digest('hex');

const exists = (key: string): Promise<boolean> =>
  blobStore.statObject(key).then(
    () => true,
    (err: unknown) => {
      if (isBlobNotFound(err)) return false;
      throw err;
    },
  );

const noProgress = (): void => undefined;

async function videoMedia(name: string, metadata: Prisma.InputJsonObject = {}) {
  const media = await prisma.mediaFile.create({
    data: {
      versionId,
      kind: MediaKind.VIDEO,
      originalName: `${name}.mov`,
      storageKey: `itest/storage-rules/${String(Date.now())}-${name}.mov`,
      mimeType: 'video/quicktime',
      status: MediaStatus.PROCESSING,
      published: true,
      metadata,
    },
  });
  return media;
}

beforeAll(async () => {
  token = await loginAdmin(app);
  const studio = await prisma.studio.findFirstOrThrow();
  const suffix = Date.now();
  const project = await prisma.project.create({
    data: {
      studioId: studio.id,
      name: `itest-storage-${String(suffix)}`,
      slug: `itest-storage-${String(suffix)}`,
    },
  });
  const sequence = await prisma.sequence.create({
    data: { projectId: project.id, code: 'SQ010', name: 'SQ010', order: 0 },
  });
  const shot = await prisma.shot.create({
    data: { projectId: project.id, sequenceId: sequence.id, code: 'SH010', name: 'SH010', order: 0 },
  });
  const task = await prisma.task.create({
    data: { shotId: shot.id, name: 'comp', type: TaskType.COMPOSITING, department: 'COMPOSITING' },
  });
  const version = await prisma.$transaction(async (tx) =>
    tx.version.create({
      data: {
        mediaId: await resolveVersionStack(tx, { taskId: task.id }),
        name: 'v001',
        status: VersionStatus.PUBLISHED,
        published: true,
      },
    }),
  );
  versionId = version.id;
  dir = await mkdtemp(join(tmpdir(), 'itest-storage-'));
  clip = join(dir, 'clip.mov');
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=320x240:rate=24',
      '-pix_fmt',
      'yuv420p',
      clip,
    ],
    { windowsHide: true },
  );
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('delayed deletion on the real store', () => {
  it('a trash purge during a backup run loses nothing: the object outlives the grace delay only', async () => {
    const key = `itest/storage-rules/${String(Date.now())}-trashed.bin`;
    await blobStore.putObject(key, Buffer.from('referenced by the dump'), 'application/octet-stream');
    // The backup dumped the database and listed the bucket; the trash empties now.
    await blobStore.remove({ key });
    const row = await prisma.pendingObjectDeletion.findFirstOrThrow({ where: { key } });
    expect(await exists(key)).toBe(true);

    // The night's purge, an hour later: the backup still copies the object it listed.
    await purgePendingDeletions({ now: new Date(row.requestedAt.getTime() + HOUR_MS), graceHours: 48 });
    expect(await exists(key)).toBe(true);

    // Two nights later the delay has run out.
    await purgePendingDeletions({ now: new Date(row.requestedAt.getTime() + 49 * HOUR_MS), graceHours: 48 });
    expect(await exists(key)).toBe(false);
    expect(await prisma.pendingObjectDeletion.count({ where: { key } })).toBe(0);
  });

  it('control: with no delay the same purge loses the object the backup listed', async () => {
    const key = `itest/storage-rules/${String(Date.now())}-control.bin`;
    await blobStore.putObject(key, Buffer.from('referenced by the dump'), 'application/octet-stream');
    await blobStore.remove({ key });
    const row = await prisma.pendingObjectDeletion.findFirstOrThrow({ where: { key } });
    await purgePendingDeletions({ now: new Date(row.requestedAt.getTime() + 1000), graceHours: 0 });
    expect(await exists(key)).toBe(false);
  });
});

describe('the transcode keeps originals and never writes over a master', () => {
  it('keeps the camera original byte-identical through the transcode and a rebuild', async () => {
    const media = await videoMedia('plate');
    await blobStore.uploadFile(media.storageKey, clip, 'video/quicktime');
    const before = await sha256(media.storageKey);

    await handle(media.id, 'transcode', noProgress);
    const first = await prisma.mediaFile.findUniqueOrThrow({ where: { id: media.id } });
    const meta = first.metadata as { proxyServed?: boolean; proxyKey?: string; sourceDeleted?: boolean };
    expect(first.status).toBe(MediaStatus.READY);
    expect(meta.proxyServed).toBe(true);
    expect(meta.sourceDeleted).toBeUndefined();
    expect(await sha256(media.storageKey)).toBe(before);

    // Rebuild (reprocess): starts again from the original, which stays as uploaded.
    await handle(media.id, 'transcode', noProgress);
    expect(await sha256(media.storageKey)).toBe(before);
    expect(await prisma.pendingObjectDeletion.count({ where: { key: media.storageKey } })).toBe(0);
    expect(await exists(meta.proxyKey ?? '')).toBe(true);
  }, 120_000);

  it('rebuilds a video whose original was deleted into a new key, leaving its master byte-identical', async () => {
    const masterKey = `derived/itest-${String(Date.now())}/proxy.mp4`;
    const media = await videoMedia('legacy', { sourceDeleted: true, proxyKey: masterKey });
    await blobStore.uploadFile(masterKey, clip, 'video/mp4');
    const before = await sha256(masterKey);

    await handle(media.id, 'transcode', noProgress);
    const once = (await prisma.mediaFile.findUniqueOrThrow({ where: { id: media.id } })).metadata as {
      masterKey?: string;
      proxyKey?: string;
    };
    expect(once.masterKey).toBe(masterKey);
    expect(once.proxyKey).toMatch(new RegExp(`^derived/${String(media.id)}/proxy-[\\w-]+\\.mp4$`));
    expect(await sha256(masterKey)).toBe(before);

    // A second rebuild replaces the rebuilt proxy, never the master.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await handle(media.id, 'transcode', noProgress);
    const twice = (await prisma.mediaFile.findUniqueOrThrow({ where: { id: media.id } })).metadata as {
      masterKey?: string;
      proxyKey?: string;
    };
    expect(twice.masterKey).toBe(masterKey);
    expect(twice.proxyKey).not.toBe(once.proxyKey);
    expect(await sha256(masterKey)).toBe(before);
    expect(await prisma.pendingObjectDeletion.count({ where: { key: once.proxyKey ?? '' } })).toBe(1);
    expect(await prisma.pendingObjectDeletion.count({ where: { key: masterKey } })).toBe(0);
  }, 120_000);
});

describe('a media whose file is not in the backup', () => {
  it('is refused by the signer, and its review still opens with the flag and no file URL', async () => {
    const media = await videoMedia('left-out');
    await blobStore.uploadFile(media.storageKey, clip, 'video/quicktime');
    await prisma.mediaFile.update({
      where: { id: media.id },
      data: { notInBackup: true, status: MediaStatus.READY },
    });
    notInBackupIndex.invalidate();

    await expect(blobStore.getPresignedGetUrl(media.storageKey)).rejects.toMatchObject({
      statusCode: 410,
      code: 'MEDIA_NOT_IN_BACKUP',
    });

    const res = await request(app)
      .get(`/api/media/${String(media.id)}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.media.notInBackup).toBe(true);
    expect(res.body.url).toBeNull();
    expect(res.body.downloadUrl).toBeNull();

    // Any other media of the same version is signed as before.
    const kept = await videoMedia('kept');
    expect(await blobStore.getPresignedGetUrl(kept.storageKey)).toMatch(/^https?:\/\//);
  });
});
