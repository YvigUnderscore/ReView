// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn, type ChildProcess } from 'node:child_process';
import type { JobQueue, QueueDefinition } from '@review/core-server';
import { afterEach, describe, expect, it } from 'vitest';
import { env } from '../config/env.js';
import { createPgBossJobQueue } from '../lib/job-queue/pg-boss-job-queue.js';
import { onJobAbort, withJobSignal } from '../lib/jobSignal.js';

/**
 * Recovery on pg-boss (job-queue probe scenario S3), on the integration database: a worker that
 * dies mid-job has its job run again elsewhere, and a hung handler is aborted at its queue's
 * timeout, its external process killed, and the job retried. Enqueue inside a transaction (S2) and
 * retries (S1) run in the contract suite.
 */

const POLL_MS = 100;
/** Heartbeat 10 s (pg-boss's floor): a dead worker's job is failed after about twice that. */
const DEAD_WORKER_WAIT_MS = 60_000;

async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

let serial = 0;
function definition(overrides: Partial<QueueDefinition> = {}): QueueDefinition {
  serial += 1;
  return {
    name: `recovery-${String(process.pid)}-${String(Date.now())}-${String(serial)}`,
    attempts: 2,
    backoff: { type: 'fixed', delayMs: 0 },
    keepCompleted: { ageSeconds: 3600 },
    keepFailed: { ageSeconds: 3600 },
    ...overrides,
  };
}

const opened: JobQueue[] = [];
const children: ChildProcess[] = [];

function open(): JobQueue {
  const jq = createPgBossJobQueue({
    connectionString: env.DATABASE_URL,
    tuning: { heartbeatSeconds: 10 },
  });
  opened.push(jq);
  return jq;
}

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const jq of opened.splice(0)) await jq.close();
});

describe('pg-boss recovery', () => {
  it(
    'runs again elsewhere the job of a worker that stopped beating',
    async () => {
      const def = definition();
      const dying = open();
      await dying.define(def);
      let started = false;
      const lost = dying.work(
        def.name,
        () =>
          new Promise<void>(() => {
            started = true;
          }),
        { concurrency: 1 },
      );
      lost.start();
      await dying.enqueue(def.name, { n: 1 }, { key: 'orphan' });
      await waitFor(() => started, 'the first worker to take the job', 10_000);
      // The process "dies": its pg-boss instance stops, heartbeats included, the job left active.
      await lost.close(true);
      await dying.close();

      const rescuer = open();
      await rescuer.define(def);
      const attempts: number[] = [];
      const done = rescuer.work(
        def.name,
        (job) => {
          attempts.push(job.attempt);
          return Promise.resolve();
        },
        { concurrency: 1 },
      );
      done.start();
      await waitFor(
        async () => (await rescuer.getJob(def.name, 'orphan'))?.state === 'completed',
        'the job to complete on the second worker',
        DEAD_WORKER_WAIT_MS,
      );
      expect(attempts).toEqual([2]);
    },
    DEAD_WORKER_WAIT_MS + 15_000,
  );

  it('aborts a hung handler at its timeout, kills its process and runs the job again', async () => {
    const def = definition({ timeoutSeconds: 2 });
    const jq = open();
    await jq.define(def);
    const runs: { attempt: number; child: ChildProcess }[] = [];
    const worker = jq.work(
      def.name,
      (job) =>
        withJobSignal(job.signal, async () => {
          // A process that never ends on its own, standing in for a stuck ffmpeg.
          const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
          children.push(child);
          runs.push({ attempt: job.attempt, child });
          if (job.attempt > 1) {
            child.kill('SIGKILL');
            return;
          }
          await new Promise<void>((resolve) => {
            onJobAbort(() => {
              child.kill('SIGKILL');
              resolve();
            });
          });
        }),
      { concurrency: 1 },
    );
    worker.start();
    await jq.enqueue(def.name, {}, { key: 'hung' });

    await waitFor(
      async () => (await jq.getJob(def.name, 'hung'))?.state === 'completed',
      'the retried job to complete',
      30_000,
    );
    expect(runs.map((run) => run.attempt)).toEqual([1, 2]);
    const first = runs[0]?.child;
    await waitFor(
      () => first?.exitCode !== null || first.signalCode !== null,
      'the hung process to die',
      5_000,
    );
    expect(first?.signalCode).toBe('SIGKILL');
  }, 45_000);
});
