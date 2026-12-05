// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { logger } from '../../lib/logger.js';
import { jobQueue, QUEUE_NAMES, type ShotgridJobData } from '../../lib/queues.js';
import { listActiveConnections } from './ShotgridSyncService.js';
import { parseSettings } from './shotgridSettings.js';

/**
 * Rhythm of ShotGrid jobs: periodic reading and nightly reconciliation.
 *
 * This module creates no `Worker` — that is its whole reason for being. The scheduler lived in the worker's module, so a route that wanted to call it again after a
 * settings change would have started a second queue consumer in the API process. Unable to call it, the rhythm settings only took effect at restart: switching a
 * connection to "polling" polled nothing until the next deployment.
 */

/**
 * (Re)sets the periodic jobs from each connection's settings.
 * Called at startup and after any settings change: a connection switched from webhook to polling must see its rhythm change without a restart.
 */
export async function scheduleShotgridJobs(): Promise<void> {
  for (const schedule of await jobQueue.schedules(QUEUE_NAMES.SHOTGRID)) {
    if (schedule.name === 'poll' || schedule.name === 'reconcile') {
      await jobQueue.unschedule(QUEUE_NAMES.SHOTGRID, schedule.key);
    }
  }

  const connections = await listActiveConnections();
  for (const conn of connections) {
    if (conn.project.deletedAt) continue;
    const settings = parseSettings(conn.settings);

    if (settings.eventMode === 'polling') {
      await jobQueue.schedule(
        QUEUE_NAMES.SHOTGRID,
        `sgpoll-${conn.id}`,
        { kind: 'poll', connectionId: conn.id } satisfies ShotgridJobData,
        { name: 'poll', everyMs: settings.pollingIntervalSec * 1000, keepCompleted: { count: 20 } },
      );
    }

    if (settings.reconcile.enabled) {
      await jobQueue.schedule(
        QUEUE_NAMES.SHOTGRID,
        `sgreconcile-${conn.id}`,
        { kind: 'reconcile', projectId: conn.projectId } satisfies ShotgridJobData,
        { name: 'reconcile', cron: `0 ${settings.reconcile.hour} * * *`, keepCompleted: { count: 20 } },
      );
    }
  }
  logger.info({ connections: connections.length }, '[shotgrid.worker] periodic jobs scheduled');
}

/**
 * Catch-up at startup: the instance may have been offline for hours.
 * Offset by a few seconds so as not to compete with the service's startup, and spread across connections so as not to hammer the studio's site.
 */
export async function catchUpOnBoot(): Promise<void> {
  const connections = await listActiveConnections();
  let delay = 10_000;
  for (const conn of connections) {
    if (conn.project.deletedAt) continue;
    const settings = parseSettings(conn.settings);
    if (!settings.reconcile.onBoot) continue;
    await jobQueue.enqueue(
      QUEUE_NAMES.SHOTGRID,
      { kind: 'reconcile', projectId: conn.projectId } satisfies ShotgridJobData,
      {
        name: 'reconcile',
        delayMs: delay,
        key: `sgboot-${conn.id}-${Date.now()}`,
        keepCompleted: { count: 20 },
      },
    );
    delay += 15_000;
  }
}
