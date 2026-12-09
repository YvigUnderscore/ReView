// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Periodic maintenance — what is chained, and in which order.
 *
 * The worker exports nothing pure: we capture the handler it hands to the job queue and call it directly, all the purges mocked. What is verified is the **wiring** —
 * the reconciliation of frozen media lived only in the startup of the API process, whereas the process that gets killed is the worker: it therefore never ran again.
 */

type Processor = (job: { data: { kind: string } }) => Promise<void>;

const captured = vi.hoisted((): { processor?: Processor } => ({}));
const steps = vi.hoisted(() => ({ order: [] as string[] }));

const step = <T>(name: string, value: T) =>
  vi.fn(async () => {
    steps.order.push(name);
    return Promise.resolve(value);
  });

vi.mock('../lib/queues.js', () => ({
  QUEUE_NAMES: { MAINTENANCE: 'maintenance' },
  jobQueue: {
    work(_queue: string, handler: Processor) {
      captured.processor = handler;
      const worker = { on: () => worker, start: () => undefined, close: () => Promise.resolve() };
      return worker;
    },
  },
}));
vi.mock('../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../lib/settings.js', () => ({
  getNumericSetting: vi.fn(() => Promise.resolve(30)),
  getDeletionGraceHours: vi.fn(() => Promise.resolve(48)),
  SETTING_KEYS: { TRASH_RETENTION_DAYS: 'trashRetentionDays' },
}));
vi.mock('./shutdown.js', () => ({ registerWorkerShutdown: vi.fn() }));

const purges = vi.hoisted(() => ({
  trash: vi.fn(),
  derived: vi.fn(),
  uploads: vi.fn(),
  idempotency: vi.fn(),
  retention: vi.fn(),
  reconcile: vi.fn(),
  digests: vi.fn(),
  weekly: vi.fn(),
  objects: vi.fn(),
}));

vi.mock('../lib/trash.js', () => ({ purgeExpiredTrash: purges.trash }));
vi.mock('../lib/derivedPurge.js', () => ({ purgeObsoleteDerived: purges.derived }));
vi.mock('../lib/staleUploads.js', () => ({ purgeStaleUploads: purges.uploads }));
vi.mock('../lib/idempotency.js', () => ({ purgeIdempotencyRecords: purges.idempotency }));
vi.mock('../services/RetentionService.js', () => ({ sweepRetention: purges.retention }));
vi.mock('../lib/mediaReconcile.js', () => ({ reconcileStuckMedia: purges.reconcile }));
vi.mock('../services/DigestService.js', () => ({ sendDailyDigests: purges.digests }));
vi.mock('../services/WeeklyReportService.js', () => ({ sendWeeklyReports: purges.weekly }));
vi.mock('../lib/blob-store/index.js', () => ({ purgePendingDeletions: purges.objects }));

import './maintenance.worker.js';

beforeEach(() => {
  vi.clearAllMocks();
  steps.order.length = 0;
  purges.trash.mockImplementation(step('trash', 0));
  purges.derived.mockImplementation(step('derived', undefined));
  purges.uploads.mockImplementation(step('uploads', { purged: 0 }));
  purges.idempotency.mockImplementation(step('idempotency', 0));
  purges.retention.mockImplementation(step('retention', undefined));
  purges.reconcile.mockImplementation(step('reconcile', 0));
  purges.digests.mockImplementation(step('digests', 0));
  purges.weekly.mockImplementation(step('weekly', 0));
  purges.objects.mockImplementation(step('objects', { deleted: 0, failed: 0 }));
});

describe('maintenance.worker: purge pass', () => {
  it('reconciles frozen media on every pass, after the purges', async () => {
    await captured.processor?.({ data: { kind: 'purge' } });
    expect(purges.reconcile).toHaveBeenCalledTimes(1);
    expect(steps.order).toEqual([
      'trash',
      'derived',
      'uploads',
      'objects',
      'idempotency',
      'retention',
      'reconcile',
    ]);
  });

  it('does not reconcile from the send appointments', async () => {
    await captured.processor?.({ data: { kind: 'daily-digest' } });
    await captured.processor?.({ data: { kind: 'weekly-report' } });
    expect(purges.reconcile).not.toHaveBeenCalled();
    expect(steps.order).toEqual(['digests', 'weekly']);
  });
});

describe('maintenance.worker: delayed object deletions', () => {
  it('purges the deletions due under the studio grace delay, after the purges that record them', async () => {
    await captured.processor?.({ data: { kind: 'purge' } });
    expect(purges.objects).toHaveBeenCalledTimes(1);
    expect(purges.objects).toHaveBeenCalledWith(expect.objectContaining({ graceHours: 48 }));
  });
});
