// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnsupportedJobFeatureError, type QueueDefinition } from '@review/core-server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The pg-boss adapter's translation of the port, with pg-boss doubled: the options and SQL each call
 * hands to the library. The behaviour itself runs on a real PostgreSQL in the contract suite
 * (`integration/job-queue-pg-boss.itest.ts`).
 */

type Responder = (text: string, values: unknown[]) => unknown[];

const boss: { instances: FakeBoss[]; responder: Responder } = vi.hoisted(() => ({
  instances: [],
  responder: () => [],
}));

interface FakeBoss {
  options: Record<string, unknown>;
  listeners: Map<string, (error: Error) => void>;
  executeSql: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  getQueue: ReturnType<typeof vi.fn>;
  createQueue: ReturnType<typeof vi.fn>;
  updateQueue: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  work: ReturnType<typeof vi.fn>;
  offWork: ReturnType<typeof vi.fn>;
  complete: ReturnType<typeof vi.fn>;
  fail: ReturnType<typeof vi.fn>;
  schedule: ReturnType<typeof vi.fn>;
  unschedule: ReturnType<typeof vi.fn>;
  getSchedules: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
  deleteJob: ReturnType<typeof vi.fn>;
}

vi.mock('pg-boss', () => ({
  PgBoss: class {
    listeners = new Map<string, (error: Error) => void>();
    executeSql = vi.fn((text: string, values: unknown[]) =>
      Promise.resolve({ rows: boss.responder(text, values) }),
    );
    start = vi.fn(() => Promise.resolve());
    stop = vi.fn(() => Promise.resolve());
    getQueue = vi.fn(() => Promise.resolve(null));
    createQueue = vi.fn(() => Promise.resolve());
    updateQueue = vi.fn(() => Promise.resolve());
    send = vi.fn(() => Promise.resolve('job-id'));
    work = vi.fn(() => Promise.resolve('worker-1'));
    offWork = vi.fn(() => Promise.resolve());
    complete = vi.fn(() => Promise.resolve({ affected: 1 }));
    fail = vi.fn(() => Promise.resolve({ affected: 1 }));
    schedule = vi.fn(() => Promise.resolve());
    unschedule = vi.fn(() => Promise.resolve());
    getSchedules = vi.fn(() => Promise.resolve([]));
    retry = vi.fn(() => Promise.resolve({ affected: 1 }));
    deleteJob = vi.fn(() => Promise.resolve({ affected: 1 }));
    constructor(readonly options: Record<string, unknown>) {
      boss.instances.push(this);
    }
    on(event: string, listener: (error: Error) => void) {
      this.listeners.set(event, listener);
    }
    getDb() {
      return { executeSql: this.executeSql };
    }
  },
}));

const logged = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), debug: vi.fn() }));
vi.mock('../logger.js', () => ({ logger: logged }));

const { createPgBossJobQueue, finishedJobAgeSeconds, recurrenceForPeriod, UndefinedJobQueueError } =
  await import('./pg-boss-job-queue.js');

const QUEUE: QueueDefinition = {
  name: 'webhooks',
  attempts: 5,
  backoff: { type: 'exponential', delayMs: 10_000 },
  keepCompleted: { ageSeconds: 3600 },
  keepFailed: { ageSeconds: 86_400 },
};

function open(definitions: QueueDefinition[] = [QUEUE]) {
  const jq = createPgBossJobQueue({ connectionString: 'postgres://db/review', queues: definitions });
  const fake = boss.instances.at(-1);
  if (!fake) throw new Error('no pg-boss instance');
  return { jq, fake };
}

function sqlCalls(fake: FakeBoss): string[] {
  return fake.executeSql.mock.calls.map((call) => String(call[0]));
}

function fakeJob(overrides: Partial<{ id: string; data: unknown; retryCount: number }> = {}) {
  const controller = new AbortController();
  return {
    job: {
      id: 'j1',
      data: { label: 'deliver', payload: { n: 1 } },
      retryCount: 0,
      signal: controller.signal,
      ...overrides,
    },
    controller,
  };
}

/** Starts a worker and returns the batch handler pg-boss was given. */
async function startWorker(
  jq: ReturnType<typeof open>['jq'],
  fake: FakeBoss,
  handler: Parameters<typeof jq.work>[1],
) {
  const before = fake.work.mock.calls.length;
  const worker = jq.work(QUEUE.name, handler, { concurrency: 3 });
  worker.start();
  await vi.waitFor(() => {
    expect(fake.work.mock.calls.length).toBe(before + 1);
  });
  const call = fake.work.mock.calls.at(-1) as unknown as [
    string,
    Record<string, unknown>,
    (jobs: unknown[]) => Promise<void>,
  ];
  return { worker, options: call[1], batch: call[2] };
}

beforeEach(() => {
  boss.instances.length = 0;
  boss.responder = () => [];
  vi.clearAllMocks();
});

describe('finishedJobAgeSeconds', () => {
  it('keeps the longer age, and reads "drop at once" as one second', () => {
    expect(finishedJobAgeSeconds([{ ageSeconds: 60 }, { ageSeconds: 600 }])).toBe(600);
    expect(finishedJobAgeSeconds([{ ageSeconds: 0 }])).toBe(1);
  });
});

describe('recurrenceForPeriod', () => {
  it('sends a seconds cron under a minute, and a recurrence rule from a minute up', () => {
    expect(recurrenceForPeriod(15_000)).toEqual({ expression: '*/15 * * * * *', precision: 'second' });
    expect(recurrenceForPeriod(90_000)).toEqual({
      expression: 'FREQ=SECONDLY;INTERVAL=90',
      precision: 'minute',
    });
    expect(recurrenceForPeriod(86_400_000)).toEqual({
      expression: 'FREQ=SECONDLY;INTERVAL=86400',
      precision: 'minute',
    });
  });

  it('refuses a period it cannot keep', () => {
    expect(() => recurrenceForPeriod(45_000)).toThrow(UnsupportedJobFeatureError);
    expect(() => recurrenceForPeriod(500)).toThrow(UnsupportedJobFeatureError);
    expect(() => recurrenceForPeriod(1500)).toThrow(UnsupportedJobFeatureError);
  });
});

describe('createPgBossJobQueue', () => {
  it('refuses a schema that is not a plain identifier', () => {
    expect(() => createPgBossJobQueue({ connectionString: 'x', schema: 'a; drop' })).toThrow(/identifier/);
  });

  it('opens nothing until first used, then starts once and sweeps stale progress', async () => {
    const { jq, fake } = open();
    expect(fake.start).not.toHaveBeenCalled();
    expect(fake.options).toMatchObject({
      schema: 'pgboss',
      useListenNotify: true,
      superviseIntervalSeconds: 2,
    });

    await jq.counts(QUEUE.name);
    await jq.counts(QUEUE.name);
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(
      sqlCalls(fake).some((text) => text.includes('create table if not exists pgboss.review_job_progress')),
    ).toBe(true);
    expect(sqlCalls(fake).some((text) => text.includes('delete from pgboss.review_job_progress p'))).toBe(
      true,
    );
  });

  it('logs the errors pg-boss raises outside any call', () => {
    const { fake } = open();
    fake.listeners.get('error')?.(new Error('connection lost'));
    expect(logged.error).toHaveBeenCalled();
  });

  it('creates a queue with its retries, timeout, heartbeat and retention, then only updates it', async () => {
    const { jq, fake } = open([{ ...QUEUE, timeoutSeconds: 3600 }]);
    await jq.counts(QUEUE.name);
    expect(fake.createQueue).toHaveBeenCalledWith('webhooks', {
      retryLimit: 4,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 3600,
      heartbeatSeconds: 30,
      deleteAfterSeconds: 86_400,
      notify: true,
      policy: 'exclusive',
    });

    fake.getQueue.mockResolvedValueOnce({ name: 'other' });
    await jq.define({ ...QUEUE, name: 'other', backoff: { type: 'fixed', delayMs: 50 } });
    expect(fake.updateQueue).toHaveBeenCalledWith(
      'other',
      expect.not.objectContaining({ policy: expect.anything() }),
    );
    expect(fake.updateQueue.mock.calls[0]?.[1]).toMatchObject({
      retryDelay: 1,
      retryBackoff: false,
      expireInSeconds: 900,
    });
  });

  it('refuses a call on a queue it was never given', async () => {
    const { jq } = open();
    await expect(jq.enqueue('nope', {})).rejects.toBeInstanceOf(UndefinedJobQueueError);
    expect(() => jq.work('nope', () => Promise.resolve(), { concurrency: 1 })).toThrow(
      UndefinedJobQueueError,
    );
  });

  describe('enqueue', () => {
    it('wraps the data with its label and keys every job', async () => {
      const { jq, fake } = open();
      await jq.enqueue(QUEUE.name, { n: 1 });
      const [, envelope, sendOptions] = fake.send.mock.calls[0] as [string, unknown, Record<string, unknown>];
      expect(envelope).toEqual({ label: 'webhooks', payload: { n: 1 } });
      expect(typeof sendOptions.singletonKey).toBe('string');
      expect(sendOptions).not.toHaveProperty('startAfter');
      expect(sendOptions).not.toHaveProperty('db');
    });

    it('passes the key, the delay, the retention and the caller transaction', async () => {
      const { jq, fake } = open();
      const executeSql = vi.fn(() => Promise.resolve({ rows: [] }));
      await jq.enqueue(
        QUEUE.name,
        {},
        {
          name: 'deliver',
          key: 'k',
          delayMs: 5000,
          keepCompleted: { ageSeconds: 0 },
          transaction: { executeSql },
        },
      );
      const [, envelope, sendOptions] = fake.send.mock.calls[0] as [
        string,
        unknown,
        {
          singletonKey: string;
          startAfter: Date;
          deleteAfterSeconds: number;
          db: { executeSql: (t: string, v?: unknown[]) => unknown };
        },
      ];
      expect(envelope).toMatchObject({ label: 'deliver' });
      expect(sendOptions.singletonKey).toBe('k');
      expect(sendOptions.startAfter.getTime()).toBeGreaterThan(Date.now());
      expect(sendOptions.deleteAfterSeconds).toBe(1);
      await sendOptions.db.executeSql('select 1');
      await sendOptions.db.executeSql('select $1', [2]);
      expect(executeSql).toHaveBeenNthCalledWith(1, 'select 1', []);
      expect(executeSql).toHaveBeenNthCalledWith(2, 'select $1', [2]);
    });
  });

  describe('work', () => {
    it('fetches one job at a time with the probe tuning', async () => {
      const { jq, fake } = open();
      const { options } = await startWorker(jq, fake, () => Promise.resolve());
      expect(options).toEqual({
        localConcurrency: 3,
        batchSize: 1,
        pollingIntervalSeconds: 0.5,
        notifyPollingIntervalSeconds: 1,
        burstWhenReadyExceeds: 1,
      });
    });

    it('runs a job, stores its progress and completes it on its claim', async () => {
      const { jq, fake } = open();
      const seen: unknown[] = [];
      const { worker, batch } = await startWorker(jq, fake, async (job) => {
        seen.push({ name: job.name, data: job.data, attempt: job.attempt });
        await job.reportProgress({ percent: 50 });
      });
      const completed = vi.fn();
      worker.on('completed', completed);
      const { job } = fakeJob({ retryCount: 1 });

      await batch([job]);
      await batch([]);

      expect(seen).toEqual([{ name: 'deliver', data: { n: 1 }, attempt: 2 }]);
      expect(fake.executeSql).toHaveBeenCalledWith(
        expect.stringContaining('insert into pgboss.review_job_progress'),
        ['webhooks', 'j1', '{"percent":50}'],
      );
      expect(fake.complete).toHaveBeenCalledWith('webhooks', job);
      expect(completed).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'j1', name: 'deliver', attemptsMade: 2, progress: { percent: 50 } }),
      );
    });

    it('fails a job on its claim with the error, and tells the listeners', async () => {
      const { jq, fake } = open();
      const { worker, batch } = await startWorker(jq, fake, () => Promise.reject(new Error('down')));
      const failed = vi.fn();
      worker.on('failed', failed);
      const { job } = fakeJob();

      await batch([job]);
      expect(fake.fail).toHaveBeenCalledWith('webhooks', job, expect.objectContaining({ message: 'down' }));
      expect(failed).toHaveBeenCalledWith(
        expect.objectContaining({ failedReason: 'down', attemptsMade: 1 }),
        expect.any(Error),
      );
      expect(fake.complete).not.toHaveBeenCalled();
    });

    it('stays silent for a run whose claim had lapsed', async () => {
      const { jq, fake } = open();
      fake.complete.mockResolvedValueOnce({ affected: 0 });
      fake.fail.mockResolvedValueOnce({ affected: 0 });
      let fail = false;
      const { worker, batch } = await startWorker(jq, fake, () =>
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a thrown string must still fail the job
        fail ? Promise.reject('plain') : Promise.resolve(),
      );
      const listener = vi.fn();
      worker.on('completed', listener).on('failed', listener);

      await batch([fakeJob().job]);
      fail = true;
      await batch([fakeJob().job]);
      expect(listener).not.toHaveBeenCalled();
    });

    it('follows pg-boss aborting the job only while the handler runs', async () => {
      const { jq, fake } = open();
      let signal: AbortSignal | undefined;
      const { controller, job } = fakeJob();
      const { batch } = await startWorker(jq, fake, (run) => {
        signal = run.signal;
        controller.abort(new Error('expired'));
        return Promise.resolve();
      });
      await batch([job]);
      expect(signal?.aborted).toBe(true);
      // An aborted run is left to pg-boss, which fails it itself.
      expect(fake.complete).not.toHaveBeenCalled();

      const failing = fakeJob();
      const { batch: failed } = await startWorker(jq, fake, () => {
        failing.controller.abort(new Error('expired'));
        return Promise.reject(new Error('killed'));
      });
      await failed([failing.job]);
      expect(fake.fail).not.toHaveBeenCalled();

      const second = fakeJob();
      const { batch: again } = await startWorker(jq, fake, (run) => {
        signal = run.signal;
        return Promise.resolve();
      });
      await again([second.job]);
      second.controller.abort();
      expect(signal?.aborted).toBe(false);
    });

    it('aborts running jobs and stops without waiting on a forced close', async () => {
      const { jq, fake } = open();
      let signal: AbortSignal | undefined;
      let release: (() => void) | undefined;
      const { worker, batch } = await startWorker(jq, fake, (run) => {
        signal = run.signal;
        return new Promise<void>((resolve) => (release = resolve));
      });
      const running = batch([fakeJob().job]);
      await vi.waitFor(() => {
        expect(signal).toBeDefined();
      });

      await worker.close(true);
      expect(signal?.aborted).toBe(true);
      expect(fake.offWork).toHaveBeenCalledWith('webhooks', { id: 'worker-1', wait: false });
      release?.();
      await running;

      await worker.close();
      expect(fake.offWork).toHaveBeenLastCalledWith('webhooks', { id: 'worker-1', wait: true });
    });

    it('starts once, closes nothing before start, and survives a worker that cannot start', async () => {
      const { jq, fake } = open();
      const idle = jq.work(QUEUE.name, () => Promise.resolve(), { concurrency: 1 });
      await idle.close();
      expect(fake.offWork).not.toHaveBeenCalled();

      fake.work.mockRejectedValueOnce(new Error('refused'));
      const broken = jq.work(QUEUE.name, () => Promise.resolve(), { concurrency: 1 });
      broken.start();
      broken.start();
      await broken.close();
      expect(fake.work).toHaveBeenCalledTimes(1);
      expect(fake.offWork).not.toHaveBeenCalled();
      expect(logged.warn).toHaveBeenCalled();
    });
  });

  describe('schedules', () => {
    it('upserts a cron schedule by key, with its zone and one run at a time', async () => {
      const { jq, fake } = open();
      await jq.schedule(
        QUEUE.name,
        'digest',
        { kind: 'digest' },
        { name: 'daily', cron: '0 7 * * *', tz: 'Europe/Paris' },
      );
      expect(fake.schedule).toHaveBeenCalledWith(
        'webhooks',
        '0 7 * * *',
        { label: 'daily', payload: { kind: 'digest' }, tz: 'Europe/Paris' },
        { key: 'digest', precision: 'minute', singletonKey: 'schedule:digest', tz: 'Europe/Paris' },
      );

      await jq.schedule(
        QUEUE.name,
        'tick',
        {},
        { cron: '*/10 * * * * *', keepCompleted: { ageSeconds: 60 } },
      );
      expect(fake.schedule).toHaveBeenLastCalledWith(
        'webhooks',
        '*/10 * * * * *',
        { label: 'tick', payload: {} },
        { key: 'tick', precision: 'second', singletonKey: 'schedule:tick', deleteAfterSeconds: 60 },
      );
    });

    it('sends a fixed period as a recurrence and reads it back', async () => {
      const { jq, fake } = open();
      await jq.schedule(QUEUE.name, 'purge', {}, { everyMs: 86_400_000 });
      expect(fake.schedule).toHaveBeenCalledWith(
        'webhooks',
        'FREQ=SECONDLY;INTERVAL=86400',
        { label: 'purge', payload: {}, everyMs: 86_400_000 },
        expect.objectContaining({ key: 'purge', precision: 'minute' }),
      );

      fake.getSchedules.mockResolvedValueOnce([
        {
          key: 'purge',
          cron: 'FREQ=SECONDLY;INTERVAL=86400',
          data: { label: 'purge', payload: {}, everyMs: 86_400_000 },
        },
        { key: 'digest', cron: '0 7 * * *', data: { label: 'daily', payload: {}, tz: 'Europe/Paris' } },
        { key: 'raw', cron: '0 1 * * *', data: null },
      ]);
      expect(await jq.schedules(QUEUE.name)).toEqual([
        { key: 'purge', name: 'purge', cron: null, tz: null, everyMs: 86_400_000 },
        { key: 'digest', name: 'daily', cron: '0 7 * * *', tz: 'Europe/Paris', everyMs: null },
        { key: 'raw', name: 'raw', cron: '0 1 * * *', tz: null, everyMs: null },
      ]);
    });

    it('removes a schedule and says whether one existed', async () => {
      const { jq, fake } = open();
      fake.getSchedules.mockResolvedValueOnce([{ key: 'digest' }]).mockResolvedValueOnce([]);
      expect(await jq.unschedule(QUEUE.name, 'digest')).toBe(true);
      expect(await jq.unschedule(QUEUE.name, 'digest')).toBe(false);
      expect(fake.unschedule).toHaveBeenCalledTimes(1);
    });
  });

  describe('admin', () => {
    const row = (overrides: Record<string, unknown> = {}) => ({
      id: 'j1',
      data: { label: 'deliver', payload: { n: 1 } },
      state: 'failed',
      start_after: new Date(0),
      retry_count: 1,
      output: { message: 'boom' },
      created_on: new Date(0),
      started_on: new Date(1),
      completed_on: new Date(2),
      progress: 40,
      delayed: false,
      ...overrides,
    });

    it('counts jobs per port state', async () => {
      const { jq } = open();
      boss.responder = (text) =>
        text.includes('count(*)')
          ? [
              { state: 'created', delayed: false, n: '2' },
              { state: 'retry', delayed: false, n: '1' },
              { state: 'created', delayed: true, n: '4' },
              { state: 'active', delayed: false, n: '1' },
              { state: 'completed', delayed: false, n: '7' },
              { state: 'failed', delayed: false, n: '3' },
              { state: 'cancelled', delayed: false, n: '1' },
              { state: 'unknown', delayed: false, n: '9' },
            ]
          : [];
      expect(await jq.counts(QUEUE.name)).toEqual({
        waiting: 3,
        delayed: 4,
        active: 1,
        completed: 7,
        failed: 4,
      });
    });

    it('lists jobs by state, bounded, with their label and outcome', async () => {
      const { jq, fake } = open();
      boss.responder = (text) =>
        text.includes('order by j.created_on')
          ? [
              row(),
              row({ id: 'j2', state: 'completed', output: null, progress: { step: 'proxy' } }),
              row({
                id: 'j3',
                state: 'failed',
                output: { value: 'plain' },
                data: { raw: true },
                progress: null,
              }),
              row({ id: 'j4', state: 'failed', output: 'odd' }),
              row({ id: 'j5', state: 'created', retry_count: 0, output: { other: 1 } }),
            ]
          : [];
      const jobs = await jq.list(QUEUE.name, ['failed', 'completed', 'waiting'], {
        limit: 5,
        offset: 2,
        ascending: true,
      });
      expect(jobs.map((job) => [job.id, job.name, job.failedReason, job.attemptsMade, job.progress])).toEqual(
        [
          ['j1', 'deliver', 'boom', 2, 40],
          ['j2', 'deliver', null, 2, { step: 'proxy' }],
          ['j3', 'webhooks', 'plain', 2, null],
          ['j4', 'deliver', null, 2, 40],
          ['j5', 'deliver', null, 0, 40],
        ],
      );
      const listCall = fake.executeSql.mock.calls.find((call) =>
        String(call[0]).includes('order by j.created_on'),
      );
      expect(String(listCall?.[0])).toContain('asc');
      expect(listCall?.[1]).toEqual(['webhooks', 2, 5]);

      await jq.list(QUEUE.name, ['delayed', 'active']);
      const unbounded = fake.executeSql.mock.calls
        .filter((call) => String(call[0]).includes('order by j.created_on'))
        .at(-1);
      expect(String(unbounded?.[0])).toContain('desc');
      expect(unbounded?.[1]).toEqual(['webhooks', 0]);
      expect(await jq.list(QUEUE.name, [])).toEqual([]);
    });

    it('finds a job by id or key, with its state', async () => {
      const { jq } = open();
      boss.responder = (text, values) =>
        text.includes('singleton_key') && values[1] === 'k' ? [row({ state: 'active' })] : [];
      expect(await jq.getJob(QUEUE.name, 'k')).toMatchObject({
        id: 'j1',
        state: 'active',
        failedReason: null,
      });
      expect(await jq.getJob(QUEUE.name, 'missing')).toBeNull();
      boss.responder = () => [row({ state: 'strange' })];
      expect(await jq.getJob(QUEUE.name, 'j1')).toBeNull();
    });

    it('retries only a failed job found by its id', async () => {
      const { jq, fake } = open();
      boss.responder = (_text, values) => {
        if (values[1] === 'j1') return [row()];
        if (values[1] === 'j2') return [row({ id: 'j2', state: 'completed' })];
        if (values[1] === 'key') return [row()];
        return [];
      };
      expect(await jq.retry(QUEUE.name, 'j1')).toBe('retried');
      expect(fake.retry).toHaveBeenCalledWith('webhooks', 'j1');
      expect(await jq.retry(QUEUE.name, 'j2')).toBe('not-failed');
      expect(await jq.retry(QUEUE.name, 'key')).toBe('not-found');
      expect(await jq.retry(QUEUE.name, 'none')).toBe('not-found');
    });

    it('removes one job and its progress', async () => {
      const { jq, fake } = open();
      boss.responder = (text, values) =>
        text.includes('singleton_key') && values[1] === 'j1' ? [row()] : [];
      expect(await jq.remove(QUEUE.name, 'j1')).toBe(true);
      expect(fake.deleteJob).toHaveBeenCalledWith('webhooks', ['j1']);
      expect(
        sqlCalls(fake).some((text) => text.includes('delete from pgboss.review_job_progress where')),
      ).toBe(true);
      expect(await jq.remove(QUEUE.name, 'none')).toBe(false);
    });

    it('cleans failed jobs up to a limit', async () => {
      const { jq, fake } = open();
      expect(await jq.cleanFailed(QUEUE.name, 10)).toBe(0);
      expect(fake.deleteJob).not.toHaveBeenCalled();
      boss.responder = (text) => (text.startsWith('select id from') ? [{ id: 'a' }, { id: 'b' }] : []);
      expect(await jq.cleanFailed(QUEUE.name, 10)).toBe(2);
      expect(fake.deleteJob).toHaveBeenCalledWith('webhooks', ['a', 'b']);
    });
  });

  it('reports its database as healthy or not', async () => {
    const { jq, fake } = open();
    expect(await jq.healthy()).toBe(true);
    fake.executeSql.mockRejectedValueOnce(new Error('down'));
    expect(await jq.healthy()).toBe(false);
  });

  it('stops pg-boss once, and only if it started', async () => {
    const { jq, fake } = open();
    await jq.close();
    expect(fake.stop).not.toHaveBeenCalled();
    await jq.counts(QUEUE.name);
    await jq.close();
    expect(fake.stop).toHaveBeenCalledWith({ graceful: true });

    const second = open();
    second.fake.start.mockRejectedValueOnce(new Error('no database'));
    await expect(second.jq.counts(QUEUE.name)).rejects.toThrow('no database');
    await second.jq.close();
    expect(second.fake.stop).toHaveBeenCalledTimes(1);
  });
});
