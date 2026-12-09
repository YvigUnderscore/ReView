// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { QueueDefinition } from '@review/core-server';
import { env } from '../config/env.js';
import { createPgBossJobQueue } from './job-queue/pg-boss-job-queue.js';

/**
 * Job queues, behind the `JobQueue` port of `@review/core-server`, on pg-boss (PostgreSQL). The FFmpeg workers (transcoding, thumbnails) and the 3D conversion (assimp) are
 * implemented in src/workers/.
 */
export const QUEUE_NAMES = {
  MEDIA: 'media-processing',
  STORAGE_CLEANUP: 'storage-cleanup',
  WEBHOOKS: 'webhooks',
  TIMELINE_EXPORT: 'timeline-export',
  SHOTGRID: 'shotgrid',
  MAINTENANCE: 'maintenance',
  SPATIAL_THUMB: 'spatial-thumb',
  OCIO_BAKE: 'ocio-bake',
} as const;

/**
 * ShotGrid jobs (Phase 48): applying a received event, periodic reading of the event log, reconciliation, and
 * writes to ShotGrid. A single queue: the relative order of the operations on one connection matters more
 * than parallelism.
 */
export type ShotgridJobData =
  | { kind: 'event'; connectionId: number; event: unknown; deliveryId?: string | null }
  | { kind: 'poll'; connectionId: number }
  | { kind: 'reconcile'; projectId: number }
  | { kind: 'push'; connectionId: number; push: unknown };

const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;

/**
 * Finished jobs stay readable a day once completed and a week once failed (the admin's window to
 * read a failure and retry it). pg-boss keeps one age per job, so a queue keeps both for the longer.
 */
const KEEP_COMPLETED = { ageSeconds: DAY_S } as const;
const KEEP_FAILED = { ageSeconds: 7 * DAY_S } as const;

export interface MediaJobData {
  mediaObjectId: number;
  // 'scan' (37.E): antivirus alone, for media served as they are (native GLB, splats).
  kind: 'transcode' | 'thumbnail' | 'convert3d' | 'scan';
}

const mediaQueue: QueueDefinition = {
  name: QUEUE_NAMES.MEDIA,
  attempts: 3,
  backoff: { type: 'exponential', delayMs: 5000 },
  keepCompleted: KEEP_COMPLETED,
  keepFailed: KEEP_FAILED,
  // Each ffmpeg step is bounded on its own (up to 6 h for a long master): this only catches a hung run.
  timeoutSeconds: DAY_S,
};

export const enqueueMediaJob = (data: MediaJobData) =>
  jobQueue.enqueue(QUEUE_NAMES.MEDIA, data, { name: data.kind });

/**
 * Thumbnail of a spatial media (3D / Gaussian splat) — a **dedicated** queue, separate from
 * `media-processing`.
 *
 * Why not one more `kind` on the media queue: this work is decorative. It must never move a media to
 * `PROCESSING` or `FAILED`, it occupies the CPU for a long time (Cycles rendering) and it must be able to
 * fail without consequence. A separate queue with concurrency 1 isolates it from transcoding, which blocks
 * the user.
 */
export interface SpatialThumbJobData {
  mediaObjectId: number;
}

const spatialThumbQueue: QueueDefinition = {
  name: QUEUE_NAMES.SPATIAL_THUMB,
  // The GLB only exists once the conversion has finished: the first attempts may arrive too early. The
  // exponential back-off leaves more than an hour in total, which covers a heavy USD scene without
  // occupying the queue in the meantime.
  attempts: 8,
  backoff: { type: 'exponential', delayMs: 30_000 },
  keepCompleted: KEEP_COMPLETED,
  keepFailed: KEEP_FAILED,
  // A Blender render is bounded to 10 minutes; the download and upload around it are not.
  timeoutSeconds: HOUR_S,
};

/** A single render in flight per media: two closely spaced uploads/reprocesses do not launch two. */
export const spatialThumbJobId = (mediaObjectId: number) => `spatial-thumb-${mediaObjectId}`;

export const enqueueSpatialThumb = (data: SpatialThumbJobData) =>
  jobQueue.enqueue(QUEUE_NAMES.SPATIAL_THUMB, data, {
    name: 'render',
    key: spatialThumbJobId(data.mediaObjectId),
  });

/**
 * Log of storage orphans: when a MinIO deletion FAILS AFTER the database has already been purged (see
 * lib/trash), the keys/prefixes are enqueued here for retry (the database stays consistent; only the storage
 * object remains temporarily). Automatic retries (attempts + backoff) handled by
 * workers/storageCleanup.worker.
 */
export interface StorageCleanupJobData {
  keys?: string[];
  prefixes?: string[];
}

const storageCleanupQueue: QueueDefinition = {
  name: QUEUE_NAMES.STORAGE_CLEANUP,
  attempts: 8,
  backoff: { type: 'exponential', delayMs: 15000 },
  keepCompleted: KEEP_COMPLETED,
  keepFailed: KEEP_FAILED,
};

export const enqueueStorageCleanup = (data: StorageCleanupJobData) =>
  jobQueue.enqueue(QUEUE_NAMES.STORAGE_CLEANUP, data, { name: 'cleanup' });

/** Webhook delivery (36.D): one job per subscribed webhook, automatic retries. */
export interface WebhookJobData {
  webhookId: number;
  event: string;
  payload: Record<string, unknown>;
}

/** `attempts` is mirrored by `MAX_ATTEMPTS` in WebhookService (failure streak of a webhook). */
const webhookQueue: QueueDefinition = {
  name: QUEUE_NAMES.WEBHOOKS,
  attempts: 5,
  backoff: { type: 'exponential', delayMs: 10_000 },
  keepCompleted: KEEP_COMPLETED,
  keepFailed: KEEP_FAILED,
};

export const enqueueWebhookDelivery = (data: WebhookJobData) =>
  jobQueue.enqueue(QUEUE_NAMES.WEBHOOKS, data, { name: data.event });

const shotgridQueue: QueueDefinition = {
  name: QUEUE_NAMES.SHOTGRID,
  // A single attempt for events: the periodic reconciliation catches what failed, better than a pile-up of
  // retries on an unavailable site.
  attempts: 2,
  backoff: { type: 'exponential', delayMs: 15_000 },
  keepCompleted: KEEP_COMPLETED,
  keepFailed: KEEP_FAILED,
  // A reconciliation walks a whole project.
  timeoutSeconds: HOUR_S,
};

/**
 * Export of an edit as a single file (Phase 45). One job at a time per edit: the job identifier is
 * deterministic, and the queue adds nothing while a job with that key waits or runs — two clicks on
 * "export" do not launch two encodings of the same film.
 */
export interface TimelineExportJobData {
  timelineId: number;
  requestedById: number;
}

const timelineExportQueue: QueueDefinition = {
  name: QUEUE_NAMES.TIMELINE_EXPORT,
  attempts: 2,
  backoff: { type: 'exponential', delayMs: 10_000 },
  keepCompleted: KEEP_COMPLETED,
  keepFailed: KEEP_FAILED,
  // Renders and joins a whole edit, one ffmpeg run per shot.
  timeoutSeconds: DAY_S,
};

export const timelineExportJobId = (timelineId: number) => `timeline-${timelineId}`;

export const enqueueTimelineExport = (data: TimelineExportJobData) =>
  jobQueue.enqueue(QUEUE_NAMES.TIMELINE_EXPORT, data, {
    name: 'export',
    key: timelineExportJobId(data.timelineId),
  });

/**
 * Periodic maintenance (daily digest, weekly report, purges).
 *
 * These three appointments used to live in `setInterval` timers of the API process: they died with it, were
 * duplicated across two replicas, and nothing said whether they had taken place.
 * Moved to a queue, they are scheduled by the API (which alone knows `DIGEST_HOUR`) and executed by the
 * worker, with history, retries and the dashboard of the other queues.
 */
export type MaintenanceJobData = { kind: 'daily-digest' } | { kind: 'weekly-report' } | { kind: 'purge' };

const maintenanceQueue: QueueDefinition = {
  name: QUEUE_NAMES.MAINTENANCE,
  // A missed appointment is caught up by the next one: better two attempts than a pile-up of retries on a
  // SMTP server that is durably unreachable.
  attempts: 2,
  backoff: { type: 'exponential', delayMs: 60_000 },
  keepCompleted: KEEP_COMPLETED,
  keepFailed: KEEP_FAILED,
  // A digest mails every member; a purge walks the trash.
  timeoutSeconds: HOUR_S,
};

/** An OCIO display LUT bake: one config, optionally one display/view pair. */
export interface BakeRequest {
  configId: string;
  /** Specific pair to bake; otherwise all pairs of the config. */
  display?: string;
  view?: string;
  /** Re-bake even if the object already exists (tooling change). */
  force?: boolean;
}

/**
 * Display LUT baking for OCIO configs. Separate from `media-processing` for the same reason as the spatial
 * thumbnail: rare studio work (installing a config, changing OCIO tooling) that must neither delay a
 * transcode nor make a media fail. Enqueued through `workers/ocio/queue.ts` (`enqueueOcioBake`).
 */
const ocioBakeQueue: QueueDefinition = {
  name: QUEUE_NAMES.OCIO_BAKE,
  attempts: 3,
  backoff: { type: 'exponential', delayMs: 15_000 },
  keepCompleted: KEEP_COMPLETED,
  keepFailed: KEEP_FAILED,
  // Up to 2 minutes per display/view pair, every pair of a config.
  timeoutSeconds: HOUR_S,
};

/**
 * All declared queues — the single source for metrics and the dashboard.
 *
 * The label is not the queue name: `media-processing` has always been exposed as `queue="media"` in
 * Prometheus, in the provisioned Grafana dashboard and in the operations documentation.
 * Renaming it would break the existing queries.
 */
export const QUEUE_LABELS = {
  media: mediaQueue,
  'storage-cleanup': storageCleanupQueue,
  webhooks: webhookQueue,
  'timeline-export': timelineExportQueue,
  shotgrid: shotgridQueue,
  maintenance: maintenanceQueue,
  'spatial-thumb': spatialThumbQueue,
  'ocio-bake': ocioBakeQueue,
} as const satisfies Record<string, QueueDefinition>;

export type QueueLabel = keyof typeof QUEUE_LABELS;

export const ALL_QUEUES = Object.entries(QUEUE_LABELS) as ReadonlyArray<
  readonly [QueueLabel, QueueDefinition]
>;

/**
 * The job queue of the process. Connections open on first use, so importing this module (a test, a
 * script) opens nothing.
 */
export const jobQueue = createPgBossJobQueue({
  connectionString: env.DATABASE_URL,
  queues: Object.values(QUEUE_LABELS),
});

/**
 * Closes the queue's connections (clean shutdown of a process): without this, the database pool
 * of the queue keeps the process alive after `server.close()`.
 */
export async function closeQueues(): Promise<void> {
  await jobQueue.close();
}
