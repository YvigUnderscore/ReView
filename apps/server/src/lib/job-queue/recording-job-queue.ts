// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  JobContext,
  JobCounts,
  JobHandler,
  JobProgress,
  JobQueue,
  JobWorker,
} from '@review/core-server';

/**
 * A `JobQueue` for unit tests of workers: it keeps the handler each queue was given and runs it on
 * demand, with no library and no database. Test code only.
 *
 * Used through `vi.mock('…/lib/queues.js', …)`, replacing the process's `jobQueue`.
 */
export interface RecordingJobQueue extends JobQueue {
  /** Calls the handler registered for `queue` once, as a first attempt unless told otherwise. */
  run<T>(
    queue: string,
    data: T,
    overrides?: Partial<Pick<JobContext<T>, 'id' | 'name' | 'attempt' | 'signal'>> & {
      onProgress?: (progress: JobProgress) => void;
    },
  ): Promise<void>;
  readonly enqueued: { queue: string; data: unknown }[];
}

const NO_JOBS: JobCounts = { waiting: 0, delayed: 0, active: 0, completed: 0, failed: 0 };

export function createRecordingJobQueue(): RecordingJobQueue {
  const handlers = new Map<string, JobHandler<unknown>>();
  const enqueued: { queue: string; data: unknown }[] = [];

  return {
    capabilities: { transactionalEnqueue: true },
    enqueued,
    define: () => Promise.resolve(),
    enqueue(queue, data) {
      enqueued.push({ queue, data });
      return Promise.resolve();
    },
    work<T>(queue: string, handler: JobHandler<T>): JobWorker<T> {
      handlers.set(queue, handler as JobHandler<unknown>);
      const worker: JobWorker<T> = {
        start: () => undefined,
        close: () => Promise.resolve(),
        on: () => worker,
      };
      return worker;
    },
    async run(queue, data, overrides = {}) {
      const handler = handlers.get(queue);
      if (!handler) throw new Error('No handler registered for this queue', { cause: queue });
      await handler({
        id: overrides.id ?? 'job-1',
        name: overrides.name ?? queue,
        data,
        attempt: overrides.attempt ?? 1,
        signal: overrides.signal ?? new AbortController().signal,
        reportProgress(progress) {
          overrides.onProgress?.(progress);
          return Promise.resolve();
        },
      });
    },
    schedule: () => Promise.resolve(),
    unschedule: () => Promise.resolve(false),
    schedules: () => Promise.resolve([]),
    counts: () => Promise.resolve(NO_JOBS),
    list: () => Promise.resolve([]),
    getJob: () => Promise.resolve(null),
    retry: () => Promise.resolve('not-found'),
    remove: () => Promise.resolve(false),
    cleanFailed: () => Promise.resolve(0),
    healthy: () => Promise.resolve(true),
    close: () => Promise.resolve(),
  };
}
