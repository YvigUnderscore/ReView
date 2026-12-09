// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The abort signal of the job being run, reachable from deep inside its handler.
 *
 * A job's run is aborted on a forced shutdown or when it outlives its queue's timeout; the queue
 * then counts it failed and may run it again, so the external process it holds (ffmpeg) must die
 * with it, or two encodes of the same file run side by side. The signal sits in the job's context,
 * but the ffmpeg calls are a dozen frames below the handler: a worker wraps its handler in
 * `withJobSignal`, and each process launcher asks `onJobAbort` to kill its child.
 */
const current = new AsyncLocalStorage<AbortSignal>();

export function withJobSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return current.run(signal, run);
}

/**
 * Calls `stop` once if the running job is aborted (at once if it already is). Returns the function
 * that stops listening, to call when the process ends on its own. Outside a job, does nothing.
 */
export function onJobAbort(stop: () => void): () => void {
  const signal = current.getStore();
  if (!signal) return () => undefined;
  if (signal.aborted) {
    stop();
    return () => undefined;
  }
  signal.addEventListener('abort', stop, { once: true });
  return () => {
    signal.removeEventListener('abort', stop);
  };
}

/** A process stopped because its job was aborted: not an encoding failure, never worth a fallback. */
export class JobAbortedError extends Error {
  constructor(readonly label: string) {
    super('Job aborted: its process was killed');
    this.name = 'JobAbortedError';
  }
}
