// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it } from 'vitest';
import type { JobContext, JobQueue, JobRecord, JobTransaction, QueueDefinition } from './job-queue.js';
import { UnsupportedJobFeatureError } from './job-queue.js';

/**
 * The `JobQueue` contract: the behaviour every adapter shares, run against each of them (BullMQ
 * in phase 3 step 1, pg-boss from step 2). A test that only one library can pass does not belong
 * here; an adapter-specific behaviour is a `capabilities` flag, tested on both of its values.
 */

export interface JobQueueHarness {
  /** A fresh adapter instance; the suite closes it after each test. */
  create(): Promise<JobQueue>;
  /**
   * Runs `body` in a database transaction, then commits or rolls back. Required only when the
   * adapter reports `transactionalEnqueue`.
   */
  transaction?: {
    run(body: (tx: JobTransaction) => Promise<void>, outcome: 'commit' | 'rollback'): Promise<void>;
  };
}

const POLL_MS = 25;
const WAIT_MS = 10_000;

async function waitFor(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

let queueSerial = 0;

/** A queue name of its own per test, so tests never read each other's jobs. */
function definition(overrides: Partial<QueueDefinition> = {}): QueueDefinition {
  queueSerial += 1;
  return {
    name: `contract-${String(process.pid)}-${String(Date.now())}-${String(queueSerial)}`,
    attempts: 1,
    backoff: { type: 'fixed', delayMs: 50 },
    keepCompleted: { count: 100, ageSeconds: 3600 },
    keepFailed: { count: 100, ageSeconds: 3600 },
    ...overrides,
  };
}

export function describeJobQueueContract(adapterName: string, harness: JobQueueHarness): void {
  describe(`JobQueue contract: ${adapterName}`, () => {
    const opened: JobQueue[] = [];
    const closers: (() => Promise<void>)[] = [];

    async function open(overrides: Partial<QueueDefinition> = {}): Promise<{ jq: JobQueue; queue: string }> {
      const jq = await harness.create();
      opened.push(jq);
      const def = definition(overrides);
      await jq.define(def);
      return { jq, queue: def.name };
    }

    afterEach(async () => {
      for (const close of closers.splice(0)) await close();
      for (const jq of opened.splice(0)) await jq.close();
    });

    function startWorker<T>(
      jq: JobQueue,
      queue: string,
      handler: (job: JobContext<T>) => Promise<void>,
      concurrency = 1,
    ) {
      const worker = jq.work<T>(queue, handler, { concurrency });
      closers.push(() => worker.close(true));
      worker.start();
      return worker;
    }

    it('runs a job with its data, name, first attempt and a live signal', async () => {
      const { jq, queue } = await open();
      const seen: JobContext<{ n: number }>[] = [];
      const completed: JobRecord<{ n: number }>[] = [];
      const worker = startWorker<{ n: number }>(jq, queue, (job) => {
        seen.push(job);
        return Promise.resolve();
      });
      worker.on('completed', (job) => completed.push(job));

      await jq.enqueue(queue, { n: 7 }, { name: 'seven' });
      await waitFor(() => completed.length === 1, 'the completed event');

      expect(seen).toHaveLength(1);
      expect(seen[0]?.data).toEqual({ n: 7 });
      expect(seen[0]?.name).toBe('seven');
      expect(seen[0]?.attempt).toBe(1);
      expect(seen[0]?.signal.aborted).toBe(false);
      expect(completed[0]?.name).toBe('seven');
      expect(completed[0]?.data).toEqual({ n: 7 });
    });

    it('names a job after its queue when no name is given', async () => {
      const { jq, queue } = await open();
      await jq.enqueue(queue, {}, { key: 'unnamed' });
      expect((await jq.getJob(queue, 'unnamed'))?.name).toBe(queue);
    });

    it('retries a failed run up to the queue attempts, counting attempts from 1', async () => {
      const { jq, queue } = await open({ attempts: 2 });
      const attempts: number[] = [];
      const completed: string[] = [];
      const worker = startWorker(jq, queue, (job) => {
        attempts.push(job.attempt);
        return job.attempt === 1 ? Promise.reject(new Error('first run fails')) : Promise.resolve();
      });
      worker.on('completed', (job) => completed.push(job.id));

      await jq.enqueue(queue, {});
      await waitFor(() => completed.length === 1, 'the second run to complete');
      expect(attempts).toEqual([1, 2]);
    });

    it('fails a job once its attempts are spent, keeping the reason', async () => {
      const { jq, queue } = await open({ attempts: 2 });
      const failures: Error[] = [];
      const worker = startWorker(jq, queue, () => Promise.reject(new Error('always broken')));
      worker.on('failed', (_job, err) => failures.push(err));

      await jq.enqueue(queue, { what: 'broken' }, { key: 'broken-job' });
      await waitFor(async () => (await jq.counts(queue)).failed === 1, 'the job to fail');

      expect(failures.length).toBeGreaterThanOrEqual(1);
      const failed = await jq.list(queue, ['failed']);
      expect(failed).toHaveLength(1);
      expect(failed[0]?.failedReason).toContain('always broken');
      expect(failed[0]?.attemptsMade).toBe(2);
      const job = await jq.getJob(queue, 'broken-job');
      expect(job?.state).toBe('failed');
    });

    it('adds nothing when a job with the same key is still waiting', async () => {
      const { jq, queue } = await open();
      await jq.enqueue(queue, { n: 1 }, { key: 'same' });
      await jq.enqueue(queue, { n: 2 }, { key: 'same' });
      expect((await jq.counts(queue)).waiting).toBe(1);
      expect((await jq.getJob(queue, 'same'))?.data).toEqual({ n: 1 });
    });

    it('holds a delayed job until its delay has passed', async () => {
      const { jq, queue } = await open();
      await jq.enqueue(queue, {}, { key: 'later', delayMs: 60_000 });
      expect((await jq.counts(queue)).delayed).toBe(1);
      expect((await jq.getJob(queue, 'later'))?.state).toBe('delayed');
      expect(await jq.list(queue, ['delayed'])).toHaveLength(1);
    });

    it('keeps the progress a handler reports', async () => {
      const { jq, queue } = await open();
      const done: string[] = [];
      const worker = startWorker(jq, queue, async (job) => {
        await job.reportProgress(40);
        await job.reportProgress({ step: 'proxy', percent: 80 });
      });
      worker.on('completed', (job) => done.push(job.id));

      await jq.enqueue(queue, {}, { key: 'with-progress' });
      await waitFor(() => done.length === 1, 'the job to complete');
      const job = await jq.getJob(queue, 'with-progress');
      expect(job?.state).toBe('completed');
      expect(job?.progress).toEqual({ step: 'proxy', percent: 80 });
      expect(job?.startedAt).toBeInstanceOf(Date);
      expect(job?.finishedAt).toBeInstanceOf(Date);
    });

    it('counts jobs per state and lists them oldest or newest first, bounded', async () => {
      const { jq, queue } = await open();
      for (const n of [1, 2, 3]) await jq.enqueue(queue, { n }, { key: `k${String(n)}` });

      expect(await jq.counts(queue)).toEqual({ waiting: 3, delayed: 0, active: 0, completed: 0, failed: 0 });
      const oldest = await jq.list<{ n: number }>(queue, ['waiting'], { ascending: true, limit: 2 });
      expect(oldest.map((j) => j.data.n)).toEqual([1, 2]);
      const newest = await jq.list<{ n: number }>(queue, ['waiting'], { limit: 1 });
      expect(newest.map((j) => j.data.n)).toEqual([3]);
      expect(await jq.list(queue, ['waiting'])).toHaveLength(3);
    });

    it('retries a failed job from the admin, and refuses one that has not failed', async () => {
      const { jq, queue } = await open();
      let fail = true;
      const completed: string[] = [];
      const worker = startWorker(jq, queue, () =>
        fail ? Promise.reject(new Error('down')) : Promise.resolve(),
      );
      worker.on('completed', (job) => completed.push(job.id));

      await jq.enqueue(queue, {}, { key: 'retry-me' });
      await waitFor(async () => (await jq.counts(queue)).failed === 1, 'the job to fail');
      const failed = await jq.getJob(queue, 'retry-me');
      expect(failed?.state).toBe('failed');

      fail = false;
      expect(await jq.retry(queue, failed?.id ?? '')).toBe('retried');
      await waitFor(() => completed.length === 1, 'the retried job to complete');

      expect(await jq.retry(queue, failed?.id ?? '')).toBe('not-failed');
      expect(await jq.retry(queue, 'no-such-job')).toBe('not-found');
    });

    it('cleans failed jobs and removes a single job', async () => {
      const { jq, queue } = await open();
      startWorker(jq, queue, () => Promise.reject(new Error('down')));
      await jq.enqueue(queue, { n: 1 });
      await jq.enqueue(queue, { n: 2 });
      await waitFor(async () => (await jq.counts(queue)).failed === 2, 'both jobs to fail');

      expect(await jq.cleanFailed(queue, 1000)).toBe(2);
      expect((await jq.counts(queue)).failed).toBe(0);

      await jq.enqueue(queue, {}, { key: 'removable', delayMs: 60_000 });
      const job = await jq.getJob(queue, 'removable');
      expect(await jq.remove(queue, job?.id ?? '')).toBe(true);
      expect(await jq.getJob(queue, 'removable')).toBeNull();
      expect(await jq.remove(queue, 'no-such-job')).toBe(false);
    });

    it('schedules a cron job with its time zone, replaces it by key and removes it', async () => {
      const { jq, queue } = await open();
      await jq.schedule(
        queue,
        'digest',
        { kind: 'digest' },
        {
          name: 'daily-digest',
          cron: '0 7 * * *',
          tz: 'Europe/Paris',
        },
      );
      await jq.schedule(queue, 'purge', { kind: 'purge' }, { everyMs: 86_400_000 });

      let schedules = await jq.schedules(queue);
      expect(schedules.map((s) => s.key).sort()).toEqual(['digest', 'purge']);
      expect(schedules.find((s) => s.key === 'digest')).toMatchObject({
        name: 'daily-digest',
        cron: '0 7 * * *',
        tz: 'Europe/Paris',
        everyMs: null,
      });
      expect(schedules.find((s) => s.key === 'purge')).toMatchObject({ name: 'purge', everyMs: 86_400_000 });

      // Same key, new hour: replaced, never stacked beside the old one.
      await jq.schedule(
        queue,
        'digest',
        { kind: 'digest' },
        {
          name: 'daily-digest',
          cron: '0 9 * * *',
          tz: 'Europe/Paris',
        },
      );
      schedules = await jq.schedules(queue);
      expect(schedules.filter((s) => s.key === 'digest').map((s) => s.cron)).toEqual(['0 9 * * *']);

      expect(await jq.unschedule(queue, 'digest')).toBe(true);
      expect(await jq.unschedule(queue, 'digest')).toBe(false);
      expect((await jq.schedules(queue)).map((s) => s.key)).toEqual(['purge']);
    });

    it('waits for a running job on close, and aborts its signal on a forced close', async () => {
      const { jq, queue } = await open();
      const gate: { release?: () => void } = {};
      const finished: string[] = [];
      const graceful = jq.work(
        queue,
        async (job) => {
          await new Promise<void>((resolve) => (gate.release = resolve));
          finished.push(job.id);
        },
        { concurrency: 1 },
      );
      graceful.start();
      await jq.enqueue(queue, {});
      // The handler itself, not the active count: a library marks the job active before it calls the
      // handler, and releasing in between would release nothing.
      await waitFor(() => gate.release !== undefined, 'the handler to start');
      const closing = graceful.close();
      gate.release?.();
      await closing;
      expect(finished).toHaveLength(1);

      const second = await open();
      let signal: AbortSignal | undefined;
      const forced = second.jq.work(
        second.queue,
        (job) => {
          signal = job.signal;
          return new Promise<void>((resolve) => {
            job.signal.addEventListener('abort', () => {
              resolve();
            });
          });
        },
        { concurrency: 1 },
      );
      forced.start();
      await second.jq.enqueue(second.queue, {});
      await waitFor(() => signal !== undefined, 'the hung job to start');
      await forced.close(true);
      expect(signal?.aborted).toBe(true);
    });

    it('reports its storage as healthy', async () => {
      const { jq } = await open();
      expect(await jq.healthy()).toBe(true);
    });

    it('enqueues inside the caller transaction, or refuses to', async () => {
      const { jq, queue } = await open();
      if (!jq.capabilities.transactionalEnqueue) {
        const tx: JobTransaction = { executeSql: () => Promise.resolve({ rows: [] }) };
        await expect(jq.enqueue(queue, {}, { transaction: tx })).rejects.toBeInstanceOf(
          UnsupportedJobFeatureError,
        );
        expect((await jq.counts(queue)).waiting).toBe(0);
        return;
      }
      const transaction = harness.transaction;
      if (!transaction) throw new Error('A transactional adapter needs `harness.transaction`');
      await transaction.run((tx) => jq.enqueue(queue, {}, { key: 'kept', transaction: tx }), 'commit');
      await transaction.run((tx) => jq.enqueue(queue, {}, { key: 'dropped', transaction: tx }), 'rollback');
      expect(await jq.getJob(queue, 'kept')).not.toBeNull();
      expect(await jq.getJob(queue, 'dropped')).toBeNull();
    });
  });
}
