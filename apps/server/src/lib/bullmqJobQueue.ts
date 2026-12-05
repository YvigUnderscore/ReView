// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Queue, Worker, type ConnectionOptions, type Job, type JobType, type KeepJobs } from 'bullmq';
import {
  UnsupportedJobFeatureError,
  type EnqueueOptions,
  type JobCompletedListener,
  type JobCounts,
  type JobFailedListener,
  type JobHandler,
  type JobProgress,
  type JobQueue,
  type JobRecord,
  type JobState,
  type JobWorker,
  type ListOptions,
  type QueueDefinition,
  type RetentionRule,
  type RetryOutcome,
  type ScheduleOptions,
  type ScheduleRecord,
} from '@review/core-server';

/**
 * The `JobQueue` port on BullMQ and Redis: the V2 library, kept behind the port while phase 3
 * moves the queues to pg-boss on PostgreSQL. This is the only module that imports `bullmq`
 * (`workers/queueWiring.test.ts` checks it), so the switch replaces this file and nothing else.
 *
 * It does exactly what the callers did before the port: same job options, same deterministic
 * job ids for deduplication, same repeatable jobs for the schedules.
 */

/** The port's `waiting` covers every BullMQ state of a job that is ready but not running. */
const BULL_STATES: Record<JobState, readonly JobType[]> = {
  waiting: ['waiting', 'paused', 'prioritized', 'waiting-children'],
  delayed: ['delayed'],
  active: ['active'],
  completed: ['completed'],
  failed: ['failed'],
};

const PORT_STATE: Partial<Record<string, JobState>> = Object.fromEntries(
  Object.entries(BULL_STATES).flatMap(([state, types]) => types.map((type) => [type, state as JobState])),
);

/** BullMQ's `removeOnComplete`/`removeOnFail`: `true` drops at once, a number keeps the last N. */
export function keepJobs(rule: RetentionRule): boolean | number | KeepJobs {
  if (rule.ageSeconds === undefined) {
    if (rule.count === undefined) return false;
    return rule.count === 0 ? true : rule.count;
  }
  return rule.count === undefined ? { age: rule.ageSeconds } : { age: rule.ageSeconds, count: rule.count };
}

function toDate(stamp: number | undefined | null): Date | null {
  return typeof stamp === 'number' && stamp > 0 ? new Date(stamp) : null;
}

function toProgress(progress: unknown): JobProgress | null {
  if (typeof progress === 'number') return progress;
  return progress !== null && typeof progress === 'object' ? progress : null;
}

export function toJobRecord<T>(job: Job<T>): JobRecord<T> {
  return {
    id: job.id ?? '',
    name: job.name,
    data: job.data,
    attemptsMade: job.attemptsMade,
    failedReason: job.failedReason || null,
    progress: toProgress(job.progress),
    createdAt: toDate(job.timestamp),
    startedAt: toDate(job.processedOn),
    finishedAt: toDate(job.finishedOn),
  };
}

/** A call on a queue the adapter was never given: a wiring bug, named by its `queue` field. */
export class UndefinedJobQueueError extends Error {
  constructor(readonly queue: string) {
    super('Job queue is not defined');
    this.name = 'UndefinedJobQueueError';
  }
}

export interface BullmqJobQueueOptions {
  readonly connection: ConnectionOptions;
  /** Queues declared up front; more can follow through `define`. */
  readonly queues?: readonly QueueDefinition[];
}

export function createBullmqJobQueue(options: BullmqJobQueueOptions): JobQueue {
  const definitions = new Map<string, QueueDefinition>();
  const queues = new Map<string, Queue>();
  for (const definition of options.queues ?? []) definitions.set(definition.name, definition);

  /** Opened on first use: importing the queue module must not open a Redis connection. */
  function queueOf(name: string): Queue {
    const open = queues.get(name);
    if (open) return open;
    const definition = definitions.get(name);
    if (!definition) throw new UndefinedJobQueueError(name);
    const queue = new Queue(name, {
      connection: options.connection,
      defaultJobOptions: {
        attempts: definition.attempts,
        backoff: { type: definition.backoff.type, delay: definition.backoff.delayMs },
        removeOnComplete: keepJobs(definition.keepCompleted),
        removeOnFail: keepJobs(definition.keepFailed),
      },
    });
    queues.set(name, queue);
    return queue;
  }

  async function bullJob(queue: string, idOrKey: string): Promise<Job | undefined> {
    return (await queueOf(queue).getJob(idOrKey)) ?? undefined;
  }

  async function repeatables(queue: string) {
    return queueOf(queue).getRepeatableJobs();
  }

  const jobQueue: JobQueue = {
    capabilities: { transactionalEnqueue: false, retention: 'count-and-age' },

    define(definition) {
      definitions.set(definition.name, definition);
      return Promise.resolve();
    },

    async enqueue(queue, data, opts: EnqueueOptions = {}) {
      if (opts.transaction) throw new UnsupportedJobFeatureError('enqueue inside a transaction');
      await queueOf(queue).add(opts.name ?? queue, data, {
        ...(opts.key === undefined ? {} : { jobId: opts.key }),
        ...(opts.delayMs === undefined ? {} : { delay: opts.delayMs }),
        ...(opts.keepCompleted === undefined ? {} : { removeOnComplete: keepJobs(opts.keepCompleted) }),
        ...(opts.keepFailed === undefined ? {} : { removeOnFail: keepJobs(opts.keepFailed) }),
      });
    },

    work<T>(queue: string, handler: JobHandler<T>, { concurrency }: { concurrency: number }): JobWorker<T> {
      if (!definitions.has(queue)) throw new UndefinedJobQueueError(queue);
      const worker = new Worker<T, void>(
        queue,
        async (job, _token, signal) => {
          await handler({
            id: job.id ?? '',
            name: job.name,
            data: job.data,
            attempt: job.attemptsMade + 1,
            // BullMQ hands a signal to every run; the fallback only satisfies its optional type.
            signal: signal ?? new AbortController().signal,
            reportProgress: (progress) => job.updateProgress(progress),
          });
        },
        { connection: options.connection, autorun: false, concurrency },
      );
      const handle: JobWorker<T> = {
        start() {
          // The worker loop lives as long as the process: nothing to wait for here.
          void worker.run();
        },
        async close(force = false) {
          if (force) worker.cancelAllJobs('forced shutdown');
          await worker.close(force);
        },
        on(event: 'completed' | 'failed', listener: JobCompletedListener<T> | JobFailedListener<T>) {
          if (event === 'completed') {
            const onCompleted = listener as JobCompletedListener<T>;
            worker.on('completed', (job) => {
              onCompleted(toJobRecord(job));
            });
          } else {
            const onFailed = listener as JobFailedListener<T>;
            worker.on('failed', (job, err) => {
              onFailed(job ? toJobRecord(job) : undefined, err);
            });
          }
          return handle;
        },
      };
      return handle;
    },

    async schedule(queue, key, data, opts: ScheduleOptions) {
      // A key names one schedule: a new pattern replaces the old one rather than running beside it.
      await jobQueue.unschedule(queue, key);
      await queueOf(queue).add(opts.name ?? key, data, {
        // The repeat key is the schedule key: BullMQ otherwise stores a hash and forgets the id it was given.
        repeat:
          'cron' in opts
            ? { key, pattern: opts.cron, ...(opts.tz ? { tz: opts.tz } : {}) }
            : { key, every: opts.everyMs },
        jobId: key,
        ...(opts.keepCompleted === undefined ? {} : { removeOnComplete: keepJobs(opts.keepCompleted) }),
      });
    },

    async unschedule(queue, key) {
      let removed = false;
      for (const repeatable of await repeatables(queue)) {
        if (repeatable.key !== key) continue;

        if (await queueOf(queue).removeRepeatableByKey(repeatable.key)) removed = true;
      }
      return removed;
    },

    async schedules(queue): Promise<ScheduleRecord[]> {
      return (await repeatables(queue)).map((repeatable) => ({
        key: repeatable.key,
        name: repeatable.name,
        cron: repeatable.pattern ?? null,
        tz: repeatable.tz ?? null,
        everyMs: repeatable.every ? Number(repeatable.every) : null,
      }));
    },

    async counts(queue): Promise<JobCounts> {
      const raw = await queueOf(queue).getJobCounts(...Object.values(BULL_STATES).flat());
      const sum = (state: JobState) =>
        BULL_STATES[state].reduce((total, type) => total + (raw[type] ?? 0), 0);
      return {
        waiting: sum('waiting'),
        delayed: sum('delayed'),
        active: sum('active'),
        completed: sum('completed'),
        failed: sum('failed'),
      };
    },

    async list<T>(queue: string, states: readonly JobState[], opts: ListOptions = {}) {
      const offset = opts.offset ?? 0;
      const end = opts.limit === undefined ? -1 : offset + opts.limit - 1;
      const types = states.flatMap((state) => BULL_STATES[state]);
      const jobs = (await queueOf(queue).getJobs(types, offset, end, opts.ascending ?? false)) as (
        Job<T> | undefined
      )[];
      // BullMQ leaves a hole when a job disappears between its id and its body being read.
      return jobs.flatMap((job) => (job ? [toJobRecord(job)] : []));
    },

    async getJob<T>(queue: string, idOrKey: string) {
      const job = (await bullJob(queue, idOrKey)) as Job<T> | undefined;
      if (!job) return null;
      const state = PORT_STATE[await job.getState()];
      return state ? { ...toJobRecord(job), state } : null;
    },

    async retry(queue, id): Promise<RetryOutcome> {
      const job = await bullJob(queue, id);
      if (!job) return 'not-found';
      if (!(await job.isFailed())) return 'not-failed';
      await job.retry();
      return 'retried';
    },

    async remove(queue, id) {
      const job = await bullJob(queue, id);
      if (!job) return false;
      await job.remove();
      return true;
    },

    async cleanFailed(queue, limit) {
      return (await queueOf(queue).clean(0, limit, 'failed')).length;
    },

    async healthy() {
      const [first] = definitions.keys();
      if (first === undefined) return false;
      try {
        // BullMQ types its client without the Redis commands; it is an ioredis connection.
        const client = (await queueOf(first).client) as unknown as { ping(): Promise<string> };
        await client.ping();
        return true;
      } catch {
        return false;
      }
    },

    async close() {
      await Promise.all([...queues.values()].map((queue) => queue.close()));
      queues.clear();
    },
  };
  return jobQueue;
}
