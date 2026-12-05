// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { registerShutdownTask, SHUTDOWN_PHASE } from '../lib/gracefulShutdown.js';
import { logger } from '../lib/logger.js';

/**
 * Shutdown of a queue consumer (`JobWorker` of the job-queue port).
 *
 * `worker.close()` waits for active jobs to finish: that is what we want, but a
 * transcode lasts minutes and Docker only leaves a few seconds before SIGKILL.
 * So we let the graceful close run until the grace period expires, then force it:
 * its abort signal fires, the job loses its lock and is replayed, and the startup reconciliation catches
 * whatever would have stayed frozen.
 */

/** Minimal surface of a `JobWorker`, to avoid generic variance issues. */
interface ClosableWorker {
  close(force?: boolean): Promise<void>;
}

export function registerWorkerShutdown(name: string, worker: ClosableWorker): void {
  registerShutdownTask({
    name,
    phase: SHUTDOWN_PHASE.STOP_INTAKE,
    run: () => worker.close(),
    force: () => {
      void worker.close(true).catch((err: unknown) => {
        logger.warn({ err }, `[shutdown] forced close failed: ${name}`);
      });
    },
  });
}
