// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import { PgBoss, type Job, type QueueOptions, type ScheduleOptions as BossScheduleOptions } from 'pg-boss';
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
import { ignoreFailure } from '../ignoreFailure.js';
import { logger } from '../logger.js';

/**
 * The `JobQueue` port on pg-boss 12 and PostgreSQL (phase 3 step 2). The only module that imports
 * `pg-boss`. What pg-boss does not keep, the adapter keeps beside it:
 *
 * - the job's label: pg-boss names a job after its queue, so the stored data is an envelope
 *   `{ label, payload }`, unwrapped before anyone sees it;
 * - progress: one row per job in `<schema>.review_job_progress`, created at start next to pg-boss's
 *   own tables (and swept of rows whose job is gone);
 * - fixed periods: sent as a recurrence rule, or as a seconds cron under a minute.
 *
 * Tuning comes from the job-queue probe (`probes/job-queue/REPORT.md`): LISTEN/NOTIFY wakes the
 * workers, a short notify backstop catches delayed jobs falling due, one job per fetch so each has
 * its own heartbeat and expiry, and a burst on the cached ready count drains a backlog.
 */

const DEFAULT_SCHEMA = 'pgboss';
const PROGRESS_TABLE = 'review_job_progress';

/** Smallest heartbeat pg-boss accepts. */
const MIN_HEARTBEAT_S = 10;
/** A job's run may last this long unless its queue says otherwise (pg-boss's own default). */
const DEFAULT_TIMEOUT_S = 900;
/** pg-boss reads `deleteAfterSeconds: 0` as "never delete": "drop at once" is the smallest age. */
const DROP_AT_ONCE_S = 1;
const SECONDS_PER_MINUTE = 60;
const MS_PER_SECOND = 1000;

export interface PgBossTuning {
  /** Stats refresh (supervise, monitor, queue cache), which feeds the burst trigger. */
  readonly statsIntervalSeconds: number;
  /** Idle poll when LISTEN/NOTIFY is down; pg-boss wants it no longer than the backstop. */
  readonly pollingIntervalSeconds: number;
  /** Backstop poll while LISTEN/NOTIFY is up: how late a delayed job may start at worst. */
  readonly notifyPollingIntervalSeconds: number;
  /** A worker that stops beating for twice this long has its job retried elsewhere. */
  readonly heartbeatSeconds: number;
  /** Connections of the adapter's pool. */
  readonly poolSize: number;
}

/** Probe values; the stats interval sits in the 2–5 s range the probe left to measure. */
export const DEFAULT_PG_BOSS_TUNING: PgBossTuning = {
  statsIntervalSeconds: 2,
  pollingIntervalSeconds: 0.5,
  notifyPollingIntervalSeconds: 1,
  heartbeatSeconds: 30,
  poolSize: 10,
};

export interface PgBossJobQueueOptions {
  readonly connectionString: string;
  /** Database schema of pg-boss's tables and of the progress table. */
  readonly schema?: string;
  readonly tuning?: Partial<PgBossTuning>;
  /** Queues declared up front; more can follow through `define`. */
  readonly queues?: readonly QueueDefinition[];
}

/** A call on a queue the adapter was never given: a wiring bug, named by its `queue` field. */
export class UndefinedJobQueueError extends Error {
  constructor(readonly queue: string) {
    super('Job queue is not defined');
    this.name = 'UndefinedJobQueueError';
  }
}

/** What the adapter stores as pg-boss job data. */
interface Envelope {
  readonly label: string;
  readonly payload: unknown;
  /** Set on jobs of a fixed-period schedule, so `schedules()` reads the period back. */
  readonly everyMs?: number;
  /** Set on jobs of a cron schedule given a time zone. */
  readonly tz?: string;
}

function isEnvelope(value: unknown): value is Envelope {
  return value !== null && typeof value === 'object' && 'label' in value && 'payload' in value;
}

function unwrap(queue: string, data: unknown): { label: string; payload: unknown } {
  return isEnvelope(data) ? { label: data.label, payload: data.payload } : { label: queue, payload: data };
}

/** Seconds a finished job stays: pg-boss keeps one age for completed and failed jobs alike. */
export function finishedJobAgeSeconds(rules: readonly RetentionRule[]): number {
  return Math.max(DROP_AT_ONCE_S, ...rules.map((rule) => rule.ageSeconds));
}

/**
 * pg-boss's retry delay is in whole seconds and its backoff doubles from it, with jitter. A delay
 * under a second becomes one second, never zero (which would retry at once).
 */
function retryDelaySeconds(delayMs: number): number {
  return Math.max(1, Math.round(delayMs / MS_PER_SECOND));
}

/**
 * The recurrence pg-boss is given for a fixed period. Under a minute, a seconds cron (pg-boss
 * files a recurrence rule's jobs by the minute), so the period must divide a minute; from a
 * minute up, a recurrence rule, which pg-boss evaluates to the minute.
 */
export function recurrenceForPeriod(everyMs: number): { expression: string; precision: 'second' | 'minute' } {
  const seconds = everyMs / MS_PER_SECOND;
  if (!Number.isInteger(seconds) || seconds < 1)
    throw new UnsupportedJobFeatureError('a period that is not a whole number of seconds');
  if (seconds < SECONDS_PER_MINUTE) {
    if (SECONDS_PER_MINUTE % seconds !== 0) {
      throw new UnsupportedJobFeatureError('a period under a minute that does not divide a minute');
    }
    return { expression: `*/${String(seconds)} * * * * *`, precision: 'second' };
  }
  return { expression: `FREQ=SECONDLY;INTERVAL=${String(seconds)}`, precision: 'minute' };
}

/** A cron with a seconds field needs pg-boss's second precision. */
function cronPrecision(cron: string): 'second' | 'minute' {
  return cron.trim().split(/\s+/).length === 6 ? 'second' : 'minute';
}

interface JobRow {
  id: string;
  data: unknown;
  state: string;
  start_after: Date;
  retry_count: number;
  output: unknown;
  created_on: Date | null;
  started_on: Date | null;
  completed_on: Date | null;
  progress: unknown;
  delayed: boolean;
}

function portState(row: Pick<JobRow, 'state' | 'delayed'>): JobState | null {
  switch (row.state) {
    case 'created':
    case 'retry':
      return row.delayed ? 'delayed' : 'waiting';
    case 'active':
      return 'active';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'cancelled':
      return 'failed';
    default:
      return null;
  }
}

function failedReason(output: unknown): string | null {
  if (output === null || typeof output !== 'object') return null;
  if ('message' in output && typeof output.message === 'string') return output.message;
  if ('value' in output && typeof output.value === 'string') return output.value;
  return null;
}

function toProgress(progress: unknown): JobProgress | null {
  if (typeof progress === 'number') return progress;
  return progress !== null && typeof progress === 'object' ? progress : null;
}

/** Runs already finished: the one in hand counts once the job has left the queue. */
function attemptsMade(row: Pick<JobRow, 'state' | 'retry_count'>): number {
  return row.state === 'completed' || row.state === 'failed' || row.state === 'cancelled'
    ? row.retry_count + 1
    : row.retry_count;
}

function toRecord<T>(queue: string, row: JobRow): JobRecord<T> {
  const { label, payload } = unwrap(queue, row.data);
  return {
    id: row.id,
    name: label,
    data: payload as T,
    attemptsMade: attemptsMade(row),
    failedReason: row.state === 'failed' ? failedReason(row.output) : null,
    progress: toProgress(row.progress),
    createdAt: row.created_on,
    startedAt: row.started_on,
    finishedAt: row.completed_on,
  };
}

/**
 * Marks SQL text for readers and checks. Values never go through it: they are bound (`$1`); only
 * the schema and table names, checked identifiers, are interpolated.
 */
const sql = String.raw;

const STATE_FILTER: Record<JobState, string> = {
  waiting: sql`(j.state in ('created', 'retry') and j.start_after <= now())`,
  delayed: sql`(j.state in ('created', 'retry') and j.start_after > now())`,
  active: sql`j.state = 'active'`,
  completed: sql`j.state = 'completed'`,
  failed: sql`j.state in ('failed', 'cancelled')`,
};

function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

export function createPgBossJobQueue(options: PgBossJobQueueOptions): JobQueue {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Job queue schema must be a plain identifier');
  const tuning: PgBossTuning = { ...DEFAULT_PG_BOSS_TUNING, ...options.tuning };
  const progressTable = `${schema}.${PROGRESS_TABLE}`;
  const definitions = new Map<string, QueueDefinition>();
  const created = new Set<string>();
  for (const definition of options.queues ?? []) definitions.set(definition.name, definition);

  const boss = new PgBoss({
    connectionString: options.connectionString,
    schema,
    max: tuning.poolSize,
    useListenNotify: true,
    superviseIntervalSeconds: tuning.statsIntervalSeconds,
    monitorIntervalSeconds: tuning.statsIntervalSeconds,
    queueCacheIntervalSeconds: tuning.statsIntervalSeconds,
  });
  boss.on('error', (err: Error) => {
    logger.error({ err }, '[job-queue] pg-boss error');
  });

  async function query<R>(text: string, values: unknown[] = []): Promise<R[]> {
    return (await boss.getDb().executeSql(text, values)).rows as R[];
  }

  let starting: Promise<void> | undefined;
  /** Started on first use: importing the queue module must not open a connection. */
  function ready(): Promise<void> {
    starting ??= (async () => {
      await boss.start();
      await query(
        sql`create table if not exists ${progressTable} (
           queue text not null,
           job_id uuid not null,
           progress jsonb not null,
           updated_at timestamptz not null default now(),
           primary key (queue, job_id))`,
      );
      // Rows of jobs pg-boss has since deleted (retention, admin removal).
      await query(
        sql`delete from ${progressTable} p
          where not exists (select 1 from ${schema}.job j where j.name = p.queue and j.id = p.job_id)`,
      );
    })();
    return starting;
  }

  function definitionOf(queue: string): QueueDefinition {
    const definition = definitions.get(queue);
    if (!definition) throw new UndefinedJobQueueError(queue);
    return definition;
  }

  /** Creates or updates the pg-boss queue once per process, after start. */
  async function queueReady(queue: string): Promise<void> {
    const definition = definitionOf(queue);
    await ready();
    if (created.has(queue)) return;
    const settings: QueueOptions & { notify: boolean } = {
      retryLimit: definition.attempts - 1,
      retryDelay: retryDelaySeconds(definition.backoff.delayMs),
      retryBackoff: definition.backoff.type === 'exponential',
      expireInSeconds: definition.timeoutSeconds ?? DEFAULT_TIMEOUT_S,
      heartbeatSeconds: Math.max(MIN_HEARTBEAT_S, tuning.heartbeatSeconds),
      deleteAfterSeconds: finishedJobAgeSeconds([definition.keepCompleted, definition.keepFailed]),
      notify: true,
    };
    if (await boss.getQueue(queue)) {
      // The policy is fixed at creation; resending it, even unchanged, is refused.
      await boss.updateQueue(queue, settings);
    } else {
      // `exclusive` with a key on every job: one job per key while queued or running.
      await boss.createQueue(queue, { ...settings, policy: 'exclusive' });
    }
    created.add(queue);
  }

  const columns = sql`j.id, j.data, j.state, j.start_after, j.retry_count, j.output, j.created_on, j.started_on,
    j.completed_on, j.start_after > now() as delayed, p.progress`;
  const fromJobs = sql`from ${schema}.job j
    left join ${progressTable} p on p.queue = j.name and p.job_id = j.id`;

  async function findRow(queue: string, idOrKey: string): Promise<JobRow | undefined> {
    const [row] = await query<JobRow>(
      sql`select ${columns} ${fromJobs}
        where j.name = $1 and (j.id::text = $2 or j.singleton_key = $2)
        order by (j.id::text = $2) desc, j.created_on desc limit 1`,
      [queue, idOrKey],
    );
    return row;
  }

  const jobQueue: JobQueue = {
    capabilities: { transactionalEnqueue: true },

    async define(definition) {
      definitions.set(definition.name, definition);
      created.delete(definition.name);
      await queueReady(definition.name);
    },

    async enqueue(queue, data, opts: EnqueueOptions = {}) {
      await queueReady(queue);
      const envelope: Envelope = { label: opts.name ?? queue, payload: data };
      const retention =
        opts.keepCompleted || opts.keepFailed
          ? {
              deleteAfterSeconds: finishedJobAgeSeconds(
                [opts.keepCompleted, opts.keepFailed].filter(
                  (rule): rule is RetentionRule => rule !== undefined,
                ),
              ),
            }
          : {};
      const tx = opts.transaction;
      await boss.send(queue, envelope, {
        // Every job is keyed: under `exclusive`, keyless jobs would all share the empty key.
        singletonKey: opts.key ?? randomUUID(),
        ...(opts.delayMs ? { startAfter: new Date(Date.now() + opts.delayMs) } : {}),
        ...retention,
        ...(tx
          ? { db: { executeSql: (text: string, values?: unknown[]) => tx.executeSql(text, values ?? []) } }
          : {}),
      });
    },

    work<T>(queue: string, handler: JobHandler<T>, { concurrency }: { concurrency: number }): JobWorker<T> {
      definitionOf(queue);
      const completedListeners: JobCompletedListener<T>[] = [];
      const failedListeners: JobFailedListener<T>[] = [];
      const running = new Set<AbortController>();
      let workerId: Promise<string> | undefined;

      async function run(job: Job<unknown>): Promise<void> {
        const { label, payload } = unwrap(queue, job.data);
        // pg-boss also aborts `job.signal` once the job is settled, the adapter's own settling
        // included: the handler's signal follows it only while the handler runs.
        const local = new AbortController();
        const follow = () => {
          local.abort(job.signal.reason);
        };
        job.signal.addEventListener('abort', follow, { once: true });
        running.add(local);
        let progress: JobProgress | null = null;
        const startedAt = new Date();
        const record = (made: number): JobRecord<T> => ({
          id: job.id,
          name: label,
          data: payload as T,
          attemptsMade: made,
          failedReason: null,
          progress,
          createdAt: null,
          startedAt,
          finishedAt: new Date(),
        });
        try {
          await handler({
            id: job.id,
            name: label,
            data: payload as T,
            attempt: job.retryCount + 1,
            signal: local.signal,
            async reportProgress(next) {
              progress = next;
              await query(
                sql`insert into ${progressTable} (queue, job_id, progress) values ($1, $2, $3::jsonb)
                 on conflict (queue, job_id) do update set progress = excluded.progress, updated_at = now()`,
                [queue, job.id, JSON.stringify(next)],
              );
            },
          });
        } catch (reason) {
          // An aborted run is not settled here: pg-boss fails an expired run itself, and a run cut by a
          // forced shutdown is failed once its heartbeat stops. Settling it too would race them.
          if (local.signal.aborted) return;
          const error = toError(reason);
          // Settled here, on this attempt's claim, so the listeners see the stored outcome; pg-boss
          // discards what the handler returns for a job it no longer holds.
          const { affected } = await boss.fail(queue, job, error);
          if (affected > 0)
            for (const listener of failedListeners)
              listener({ ...record(job.retryCount + 1), failedReason: error.message }, error);
          return;
        } finally {
          job.signal.removeEventListener('abort', follow);
          running.delete(local);
        }
        if (local.signal.aborted) return;
        const { affected } = await boss.complete(queue, job);
        if (affected > 0) for (const listener of completedListeners) listener(record(job.retryCount + 1));
      }

      const handle: JobWorker<T> = {
        start() {
          if (workerId) return;
          workerId = queueReady(queue).then(() =>
            boss.work<unknown>(
              queue,
              {
                localConcurrency: concurrency,
                batchSize: 1,
                pollingIntervalSeconds: tuning.pollingIntervalSeconds,
                notifyPollingIntervalSeconds: tuning.notifyPollingIntervalSeconds,
                // With one job per fetch, a worker otherwise waits one poll per job of a backlog.
                burstWhenReadyExceeds: 1,
              },
              async ([job]) => {
                if (job) await run(job);
              },
            ),
          );
          // `start` returns nothing to await: a worker that cannot start is reported, not lost.
          workerId.catch(ignoreFailure('[job-queue] worker did not start', { queue }));
        },
        async close(force = false) {
          if (!workerId) return;
          const id = await workerId.catch(
            ignoreFailure('[job-queue] worker did not start', { queue }, 'debug'),
          );
          if (id === undefined) return;
          if (force) for (const controller of running) controller.abort(new Error('forced shutdown'));
          await boss.offWork(queue, { id, wait: !force });
        },
        on(event: 'completed' | 'failed', listener: JobCompletedListener<T> | JobFailedListener<T>) {
          if (event === 'completed') completedListeners.push(listener as JobCompletedListener<T>);
          else failedListeners.push(listener as JobFailedListener<T>);
          return handle;
        },
      };
      return handle;
    },

    async schedule(queue, key, data, opts: ScheduleOptions) {
      await queueReady(queue);
      const label = opts.name ?? key;
      const recurrence =
        'cron' in opts
          ? { expression: opts.cron, precision: cronPrecision(opts.cron) }
          : recurrenceForPeriod(opts.everyMs);
      const envelope: Envelope = {
        label,
        payload: data,
        ...('everyMs' in opts ? { everyMs: opts.everyMs } : {}),
        ...('cron' in opts && opts.tz ? { tz: opts.tz } : {}),
      };
      const scheduleOptions: BossScheduleOptions = {
        key,
        precision: recurrence.precision,
        // One run of a schedule at a time: a late run is not stacked behind the next.
        singletonKey: `schedule:${key}`,
        ...('cron' in opts && opts.tz ? { tz: opts.tz } : {}),
        ...(opts.keepCompleted ? { deleteAfterSeconds: finishedJobAgeSeconds([opts.keepCompleted]) } : {}),
      };
      // `schedule` upserts by key: a new pattern replaces the old one.
      await boss.schedule(queue, recurrence.expression, envelope, scheduleOptions);
    },

    async unschedule(queue, key) {
      await queueReady(queue);
      if ((await boss.getSchedules(queue, key)).length === 0) return false;
      await boss.unschedule(queue, key);
      return true;
    },

    async schedules(queue): Promise<ScheduleRecord[]> {
      await queueReady(queue);
      return (await boss.getSchedules(queue)).map((schedule) => {
        const envelope = isEnvelope(schedule.data) ? schedule.data : undefined;
        const everyMs = envelope?.everyMs ?? null;
        return {
          key: schedule.key,
          name: envelope?.label ?? schedule.key,
          cron: everyMs === null ? schedule.cron : null,
          tz: envelope?.tz ?? null,
          everyMs,
        };
      });
    },

    async counts(queue): Promise<JobCounts> {
      await queueReady(queue);
      const rows = await query<{ state: string; delayed: boolean; n: string }>(
        sql`select j.state, j.start_after > now() as delayed, count(*) as n
           from ${schema}.job j where j.name = $1 group by 1, 2`,
        [queue],
      );
      const counts: JobCounts = { waiting: 0, delayed: 0, active: 0, completed: 0, failed: 0 };
      for (const row of rows) {
        const state = portState(row);
        if (state) counts[state] += Number(row.n);
      }
      return counts;
    },

    async list<T>(queue: string, states: readonly JobState[], opts: ListOptions = {}) {
      await queueReady(queue);
      if (states.length === 0) return [];
      const where = states.map((state) => STATE_FILTER[state]).join(' or ');
      const order = opts.ascending ? 'asc' : 'desc';
      const rows = await query<JobRow>(
        sql`select ${columns} ${fromJobs}
          where j.name = $1 and (${where})
          order by j.created_on ${order}, j.id ${order}
          offset $2 ${opts.limit === undefined ? '' : 'limit $3'}`,
        opts.limit === undefined ? [queue, opts.offset ?? 0] : [queue, opts.offset ?? 0, opts.limit],
      );
      return rows.map((row) => toRecord<T>(queue, row));
    },

    async getJob<T>(queue: string, idOrKey: string) {
      await queueReady(queue);
      const row = await findRow(queue, idOrKey);
      const state = row ? portState(row) : null;
      return row && state ? { ...toRecord<T>(queue, row), state } : null;
    },

    async retry(queue, id): Promise<RetryOutcome> {
      await queueReady(queue);
      const row = await findRow(queue, id);
      if (row?.id !== id) return 'not-found';
      if (row.state !== 'failed') return 'not-failed';
      await boss.retry(queue, id);
      return 'retried';
    },

    async remove(queue, id) {
      await queueReady(queue);
      const row = await findRow(queue, id);
      if (row?.id !== id) return false;
      await boss.deleteJob(queue, [id]);
      await query(sql`delete from ${progressTable} where queue = $1 and job_id = $2`, [queue, id]);
      return true;
    },

    async cleanFailed(queue, limit) {
      await queueReady(queue);
      const ids = (
        await query<{ id: string }>(
          sql`select id from ${schema}.job where name = $1 and state in ('failed', 'cancelled')
            order by completed_on limit $2`,
          [queue, limit],
        )
      ).map((row) => row.id);
      if (ids.length === 0) return 0;
      await boss.deleteJob(queue, ids);
      await query(sql`delete from ${progressTable} where queue = $1 and job_id = any($2::uuid[])`, [
        queue,
        ids,
      ]);
      return ids.length;
    },

    async healthy() {
      try {
        await ready();
        await query('select 1');
        return true;
      } catch {
        return false;
      }
    },

    async close() {
      if (!starting) return;
      await starting.catch(ignoreFailure('[job-queue] queue did not start', {}, 'debug'));
      await boss.stop({ graceful: true });
      starting = undefined;
      created.clear();
    },
  };
  return jobQueue;
}
