// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnsupportedJobFeatureError } from '@review/core-server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The BullMQ adapter's translation of the port, with BullMQ doubled: the options each call hands to the
 * library are what keeps "no behaviour change" true. The behaviour itself runs on a real Redis in the
 * contract suite (`integration/job-queue-bullmq.itest.ts`).
 */

const bull = vi.hoisted(() => ({
  queues: [] as {
    name: string;
    opts: unknown;
    add: ReturnType<typeof vi.fn>;
    getJobs: ReturnType<typeof vi.fn>;
    getJobCounts: ReturnType<typeof vi.fn>;
    getRepeatableJobs: ReturnType<typeof vi.fn>;
    removeRepeatableByKey: ReturnType<typeof vi.fn>;
    getJob: ReturnType<typeof vi.fn>;
    clean: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    client: Promise<unknown>;
  }[],
  workers: [] as {
    name: string;
    processor: (...args: unknown[]) => Promise<void>;
    opts: unknown;
    cancelAllJobs: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    listeners: Map<string, (...args: unknown[]) => void>;
  }[],
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn(() => Promise.resolve({}));
    getJobs = vi.fn(() => Promise.resolve([]));
    getJobCounts = vi.fn(() => Promise.resolve({}));
    getRepeatableJobs = vi.fn(() => Promise.resolve([]));
    removeRepeatableByKey = vi.fn(() => Promise.resolve(true));
    getJob = vi.fn(() => Promise.resolve(undefined));
    clean = vi.fn(() => Promise.resolve([]));
    close = vi.fn(() => Promise.resolve());
    client: Promise<unknown> = Promise.resolve({ ping: () => Promise.resolve('PONG') });
    constructor(
      readonly name: string,
      readonly opts: unknown,
    ) {
      bull.queues.push(this);
    }
  },
  Worker: class {
    cancelAllJobs = vi.fn();
    close = vi.fn(() => Promise.resolve());
    listeners = new Map<string, (...args: unknown[]) => void>();
    on(event: string, listener: (...args: unknown[]) => void) {
      this.listeners.set(event, listener);
      return this;
    }
    run() {
      return Promise.resolve();
    }
    constructor(
      readonly name: string,
      readonly processor: (...args: unknown[]) => Promise<void>,
      readonly opts: unknown,
    ) {
      bull.workers.push(this);
    }
  },
}));

import { createBullmqJobQueue, keepJobs, toJobRecord, UndefinedJobQueueError } from './bullmqJobQueue.js';

const MEDIA = {
  name: 'media-processing',
  attempts: 3,
  backoff: { type: 'exponential', delayMs: 5000 },
  keepCompleted: { count: 100 },
  keepFailed: { ageSeconds: 86_400, count: 200 },
} as const;

const connection = { host: 'redis.test' };

beforeEach(() => {
  bull.queues.length = 0;
  bull.workers.length = 0;
});

describe('keepJobs', () => {
  it('maps retention rules onto removeOnComplete/removeOnFail', () => {
    expect(keepJobs({ count: 100 })).toBe(100);
    expect(keepJobs({ count: 0 })).toBe(true);
    expect(keepJobs({})).toBe(false);
    expect(keepJobs({ ageSeconds: 600 })).toEqual({ age: 600 });
    expect(keepJobs({ ageSeconds: 600, count: 100 })).toEqual({ age: 600, count: 100 });
  });
});

describe('toJobRecord', () => {
  it('turns BullMQ stamps into dates and keeps a structured progress', () => {
    const record = toJobRecord({
      id: '7',
      name: 'transcode',
      data: { mediaObjectId: 1 },
      attemptsMade: 1,
      failedReason: '',
      progress: { step: 'proxy' },
      timestamp: 1_000,
      processedOn: 2_000,
      finishedOn: undefined,
    } as never);
    expect(record).toEqual({
      id: '7',
      name: 'transcode',
      data: { mediaObjectId: 1 },
      attemptsMade: 1,
      failedReason: null,
      progress: { step: 'proxy' },
      createdAt: new Date(1_000),
      startedAt: new Date(2_000),
      finishedAt: null,
    });
    expect(toJobRecord({ progress: false, attemptsMade: 0 } as never).progress).toBeNull();
  });
});

describe('createBullmqJobQueue', () => {
  it('opens no queue before its first use, then gives it the definition as defaults', async () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    expect(bull.queues).toHaveLength(0);

    await jq.enqueue('media-processing', { mediaObjectId: 1 }, { name: 'transcode' });
    expect(bull.queues).toHaveLength(1);
    expect(bull.queues[0]?.opts).toEqual({
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: { age: 86_400, count: 200 },
      },
    });
    expect(bull.queues[0]?.add).toHaveBeenCalledWith('transcode', { mediaObjectId: 1 }, {});
  });

  it('passes the key as the job id, and only the options given', async () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    await jq.enqueue(
      'media-processing',
      {},
      {
        key: 'k',
        delayMs: 60_000,
        keepCompleted: { count: 0 },
        keepFailed: { count: 0 },
      },
    );
    expect(bull.queues[0]?.add).toHaveBeenCalledWith(
      'media-processing',
      {},
      {
        jobId: 'k',
        delay: 60_000,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  });

  it('refuses a transactional enqueue instead of enqueueing outside the transaction', async () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    const transaction = { executeSql: () => Promise.resolve({ rows: [] }) };
    await expect(jq.enqueue('media-processing', {}, { transaction })).rejects.toBeInstanceOf(
      UnsupportedJobFeatureError,
    );
    expect(jq.capabilities.transactionalEnqueue).toBe(false);
  });

  it('refuses a queue that was never defined', async () => {
    const jq = createBullmqJobQueue({ connection });
    await expect(jq.enqueue('nowhere', {})).rejects.toMatchObject(new UndefinedJobQueueError('nowhere'));
    await expect(jq.enqueue('nowhere', {})).rejects.toHaveProperty('queue', 'nowhere');
    expect(() => jq.work('nowhere', () => Promise.resolve(), { concurrency: 1 })).toThrow(
      UndefinedJobQueueError,
    );
    await jq.define(MEDIA);
    await expect(jq.enqueue('media-processing', {})).resolves.toBeUndefined();
  });

  it('reads every waiting-like BullMQ state as waiting, over a bounded range', async () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    await jq.list('media-processing', ['waiting', 'active', 'delayed'], { limit: 2000 });
    await jq.list('media-processing', ['failed']);
    const [first, second] = bull.queues[0]?.getJobs.mock.calls ?? [];
    expect(first).toEqual([
      ['waiting', 'paused', 'prioritized', 'waiting-children', 'active', 'delayed'],
      0,
      1999,
      false,
    ]);
    expect(second).toEqual([['failed'], 0, -1, false]);
  });

  it('sums the waiting-like states in the counts', async () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    await jq.counts('media-processing');
    bull.queues[0]?.getJobCounts.mockResolvedValue({
      waiting: 2,
      paused: 1,
      prioritized: 1,
      active: 3,
      failed: 4,
    });
    expect(await jq.counts('media-processing')).toEqual({
      waiting: 4,
      delayed: 0,
      active: 3,
      completed: 0,
      failed: 4,
    });
  });

  it('runs a handler with a context built from the BullMQ job, and aborts on a forced close', async () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    const handler = vi.fn(() => Promise.resolve());
    const worker = jq.work('media-processing', handler, { concurrency: 2 });
    const bullWorker = bull.workers[0];
    expect(bullWorker?.opts).toEqual({ connection, autorun: false, concurrency: 2 });

    const updateProgress = vi.fn(() => Promise.resolve());
    const signal = new AbortController().signal;
    await bullWorker?.processor(
      { id: '9', name: 'thumbnail', data: { a: 1 }, attemptsMade: 1, updateProgress },
      'token',
      signal,
    );
    const context = (handler.mock.calls[0] as unknown[] | undefined)?.[0] as {
      attempt: number;
      signal: AbortSignal;
      reportProgress: (p: number) => Promise<void>;
    };
    expect(context).toMatchObject({ id: '9', name: 'thumbnail', data: { a: 1 }, attempt: 2, signal });
    await context.reportProgress(50);
    expect(updateProgress).toHaveBeenCalledWith(50);

    await worker.close();
    expect(bullWorker?.cancelAllJobs).not.toHaveBeenCalled();
    await worker.close(true);
    expect(bullWorker?.cancelAllJobs).toHaveBeenCalledWith('forced shutdown');
    expect(bullWorker?.close).toHaveBeenLastCalledWith(true);
  });

  it('keys a schedule by the given key, replacing the one already there', async () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    await jq.counts('media-processing');
    const queue = bull.queues[0]!;
    queue.getRepeatableJobs.mockResolvedValue([
      { key: 'digest', name: 'daily-digest', pattern: '0 7 * * *', tz: 'Europe/Paris', every: null },
      { key: '3f1a', name: 'purge', pattern: null, tz: null, every: '86400000' },
    ]);

    await jq.schedule(
      'media-processing',
      'digest',
      { kind: 'digest' },
      {
        name: 'daily-digest',
        cron: '0 9 * * *',
        tz: 'Europe/Paris',
        keepCompleted: { count: 20 },
      },
    );
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith('digest');
    expect(queue.add).toHaveBeenLastCalledWith(
      'daily-digest',
      { kind: 'digest' },
      {
        repeat: { key: 'digest', pattern: '0 9 * * *', tz: 'Europe/Paris' },
        jobId: 'digest',
        removeOnComplete: 20,
      },
    );

    await jq.schedule('media-processing', 'poll', {}, { everyMs: 60_000 });
    expect(queue.add).toHaveBeenLastCalledWith(
      'poll',
      {},
      { repeat: { key: 'poll', every: 60_000 }, jobId: 'poll' },
    );

    expect(await jq.schedules('media-processing')).toEqual([
      { key: 'digest', name: 'daily-digest', cron: '0 7 * * *', tz: 'Europe/Paris', everyMs: null },
      { key: '3f1a', name: 'purge', cron: null, tz: null, everyMs: 86_400_000 },
    ]);
    expect(await jq.unschedule('media-processing', 'nothing')).toBe(false);
  });

  it('reads, retries, removes and cleans jobs through the BullMQ job', async () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    await jq.counts('media-processing');
    const queue = bull.queues[0]!;
    const job = (state: string, failed: boolean) => ({
      id: 'j1',
      name: 'transcode',
      data: {},
      attemptsMade: 3,
      getState: vi.fn(() => Promise.resolve(state)),
      isFailed: vi.fn(() => Promise.resolve(failed)),
      retry: vi.fn(() => Promise.resolve()),
      remove: vi.fn(() => Promise.resolve()),
    });

    expect(await jq.getJob('media-processing', 'j1')).toBeNull();
    expect(await jq.retry('media-processing', 'j1')).toBe('not-found');
    expect(await jq.remove('media-processing', 'j1')).toBe(false);

    const failed = job('failed', true);
    queue.getJob.mockResolvedValue(failed);
    expect(await jq.getJob('media-processing', 'j1')).toMatchObject({ id: 'j1', state: 'failed' });
    expect(await jq.retry('media-processing', 'j1')).toBe('retried');
    expect(failed.retry).toHaveBeenCalledTimes(1);
    expect(await jq.remove('media-processing', 'j1')).toBe(true);

    queue.getJob.mockResolvedValue(job('prioritized', false));
    expect((await jq.getJob('media-processing', 'j1'))?.state).toBe('waiting');
    expect(await jq.retry('media-processing', 'j1')).toBe('not-failed');
    queue.getJob.mockResolvedValue(job('unknown', false));
    expect(await jq.getJob('media-processing', 'j1')).toBeNull();

    queue.clean.mockResolvedValue(['a', 'b']);
    expect(await jq.cleanFailed('media-processing', 1000)).toBe(2);
    expect(queue.clean).toHaveBeenCalledWith(0, 1000, 'failed');
  });

  it('reports health from a ping, and closes the queues it opened', async () => {
    expect(await createBullmqJobQueue({ connection }).healthy()).toBe(false);
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    expect(await jq.healthy()).toBe(true);
    bull.queues[0]!.client = Promise.reject(new Error('down'));
    expect(await jq.healthy()).toBe(false);
    await jq.close();
    expect(bull.queues[0]?.close).toHaveBeenCalledTimes(1);
  });

  it('starts the worker and relays its events as job records', () => {
    const jq = createBullmqJobQueue({ connection, queues: [MEDIA] });
    const completed = vi.fn();
    const failed = vi.fn();
    const worker = jq.work('media-processing', () => Promise.resolve(), { concurrency: 1 });
    worker.on('completed', completed).on('failed', failed);
    worker.start();
    const listeners = bull.workers[0]!.listeners;
    listeners.get('completed')?.({ id: '1', name: 'n', data: {}, attemptsMade: 1 });
    listeners.get('failed')?.(undefined, new Error('stalled'));
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ id: '1', name: 'n' }));
    expect(failed).toHaveBeenCalledWith(undefined, expect.any(Error));
  });
});
