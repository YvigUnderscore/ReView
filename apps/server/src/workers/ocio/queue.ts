// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { jobQueue, QUEUE_NAMES } from '../../lib/queues.js';
import { logger } from '../../lib/logger.js';
import type { BakeRequest } from './bakeJob.js';

/**
 * Requests a bake. **Never throws**: a config installs even without a reachable Redis,
 * and the viewer can fall back to the colorimetric bake on demand.
 *
 * The queue itself is declared in `lib/queues.ts` with the others (metrics label, shutdown
 * through `closeQueues()`, wiring test).
 */
export async function enqueueOcioBake(req: BakeRequest): Promise<void> {
  try {
    await jobQueue.enqueue(QUEUE_NAMES.OCIO_BAKE, req, {
      name: 'bake',
      key: `${req.configId}:${req.display ?? '*'}:${req.view ?? '*'}`,
    });
  } catch (err) {
    logger.warn({ err, configId: req.configId }, 'ocio bake: enqueue failed');
  }
}
