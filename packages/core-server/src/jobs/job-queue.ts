// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The `JobQueue` port: every background job of the core and of its plugins goes through it.
 *
 * Phase 3 swaps the library behind it (BullMQ on Redis first, then pg-boss 12 on PostgreSQL),
 * so the port only names what both can carry, and says plainly where an adapter differs
 * (`capabilities`) instead of faking a feature. The shared behaviour is pinned by the contract
 * suite exported from `@review/core-server/testing`, which every adapter runs.
 */

/** How long finished jobs stay readable. `count: 0` drops them as soon as they finish. */
export interface RetentionRule {
  /** Keep at most this many jobs. */
  readonly count?: number;
  /** Keep jobs for at most this many seconds. */
  readonly ageSeconds?: number;
}

export interface QueueDefinition {
  readonly name: string;
  /** Runs before a job counts as failed, the first one included. */
  readonly attempts: number;
  /** Delay before a retry: fixed, or doubled after each failed run. */
  readonly backoff: { readonly type: 'exponential' | 'fixed'; readonly delayMs: number };
  readonly keepCompleted: RetentionRule;
  readonly keepFailed: RetentionRule;
  /**
   * How long one run may last before it is aborted and counted as failed. Omitted: the adapter's
   * default (15 minutes on pg-boss). Handlers that run an external process honour the signal.
   */
  readonly timeoutSeconds?: number;
}

/**
 * The caller's open database transaction, in the shape of node-postgres's `query`: an adapter
 * that supports it writes the job in that transaction, so a rollback drops the job too.
 */
export interface JobTransaction {
  executeSql(text: string, values: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface EnqueueOptions {
  /** Label shown in the jobs admin and the metrics. Defaults to the queue name. */
  readonly name?: string;
  /**
   * Deduplication key: while a job with this key waits, is delayed or runs, enqueueing another
   * one with the same key adds nothing. The key also finds the job again (`getJob`).
   */
  readonly key?: string;
  readonly delayMs?: number;
  readonly keepCompleted?: RetentionRule;
  readonly keepFailed?: RetentionRule;
  /** Enqueue inside this transaction. Rejected by an adapter without `transactionalEnqueue`. */
  readonly transaction?: JobTransaction;
}

/** `waiting` covers every job ready to run but not running yet. */
export type JobState = 'waiting' | 'delayed' | 'active' | 'completed' | 'failed';

export const JOB_STATES: readonly JobState[] = ['waiting', 'delayed', 'active', 'completed', 'failed'];

export type JobCounts = Record<JobState, number>;

/** Progress as the handler reported it: a percentage or a structured step. */
export type JobProgress = number | object;

/** A job as the admin and the event listeners see it. */
export interface JobRecord<T = unknown> {
  readonly id: string;
  readonly name: string;
  readonly data: T;
  /** Runs already finished, failed ones included. */
  readonly attemptsMade: number;
  readonly failedReason: string | null;
  readonly progress: JobProgress | null;
  readonly createdAt: Date | null;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
}

/** What a handler receives for one run of a job. */
export interface JobContext<T> {
  readonly id: string;
  readonly name: string;
  readonly data: T;
  /** 1 for the first run. */
  readonly attempt: number;
  /**
   * Aborted when the run must stop: a forced shutdown, or (pg-boss) a run past its expiry.
   * Handlers that hold an external process (ffmpeg, Blender) kill it on abort.
   */
  readonly signal: AbortSignal;
  /** Best effort: callers never fail a job because a progress write failed. */
  reportProgress(progress: JobProgress): Promise<void>;
}

export type JobHandler<T> = (job: JobContext<T>) => Promise<void>;

export interface WorkOptions {
  /** Runs of this queue handled at once by this worker. */
  readonly concurrency: number;
}

export type JobCompletedListener<T> = (job: JobRecord<T>) => void;
/** `job` is missing when the library failed a run it could no longer read (a stalled job). */
export type JobFailedListener<T> = (job: JobRecord<T> | undefined, error: Error) => void;

/** One queue's consumer. Created stopped: `start()` begins taking jobs. */
export interface JobWorker<T> {
  start(): void;
  /**
   * Stops taking jobs and waits for the running ones. With `force`, aborts their signals and
   * returns without waiting; the library runs them again later.
   */
  close(force?: boolean): Promise<void>;
  on(event: 'completed', listener: JobCompletedListener<T>): this;
  on(event: 'failed', listener: JobFailedListener<T>): this;
}

/** A recurring job: a cron pattern (with its time zone) or a fixed period. */
export type ScheduleTiming = { readonly cron: string; readonly tz?: string } | { readonly everyMs: number };

export type ScheduleOptions = ScheduleTiming & {
  /** Label of the jobs it creates. Defaults to the key. */
  readonly name?: string;
  readonly keepCompleted?: RetentionRule;
};

export interface ScheduleRecord {
  readonly key: string;
  readonly name: string;
  readonly cron: string | null;
  readonly tz: string | null;
  readonly everyMs: number | null;
}

export interface ListOptions {
  readonly offset?: number;
  /** Omitted: every job in those states. */
  readonly limit?: number;
  /** Oldest first. Default: newest first. */
  readonly ascending?: boolean;
}

export type RetryOutcome = 'retried' | 'not-found' | 'not-failed';

export interface JobQueueCapabilities {
  /** `enqueue` honours `transaction`. */
  readonly transactionalEnqueue: boolean;
  /** Which retention rules the adapter applies: both, or the age only. */
  readonly retention: 'count-and-age' | 'age';
}

export interface JobQueue {
  readonly capabilities: JobQueueCapabilities;
  /** Declares a queue and its defaults. Idempotent; required before any other call on it. */
  define(definition: QueueDefinition): Promise<void>;
  enqueue(queue: string, data: unknown, options?: EnqueueOptions): Promise<void>;
  work<T>(queue: string, handler: JobHandler<T>, options: WorkOptions): JobWorker<T>;
  /** Creates or replaces the recurring job with this key. */
  schedule(queue: string, key: string, data: unknown, options: ScheduleOptions): Promise<void>;
  /** Removes the recurring job with this key; returns whether one existed. */
  unschedule(queue: string, key: string): Promise<boolean>;
  schedules(queue: string): Promise<ScheduleRecord[]>;
  counts(queue: string): Promise<JobCounts>;
  list<T = unknown>(
    queue: string,
    states: readonly JobState[],
    options?: ListOptions,
  ): Promise<JobRecord<T>[]>;
  /** By id, or by deduplication key (the latest job enqueued with it). */
  getJob<T = unknown>(queue: string, idOrKey: string): Promise<(JobRecord<T> & { state: JobState }) | null>;
  /** Runs a failed job again. */
  retry(queue: string, id: string): Promise<RetryOutcome>;
  remove(queue: string, id: string): Promise<boolean>;
  /** Deletes up to `limit` failed jobs; returns how many. */
  cleanFailed(queue: string, limit: number): Promise<number>;
  /** Whether the queue's storage answers. */
  healthy(): Promise<boolean>;
  /** Closes the producer connections (workers close through their own `close`). */
  close(): Promise<void>;
}

/** A feature the adapter's library does not offer: refused, never silently degraded. */
export class UnsupportedJobFeatureError extends Error {
  constructor(feature: string) {
    super(`Job queue: unsupported feature: ${feature}`);
    this.name = 'UnsupportedJobFeatureError';
  }
}
