// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { jobQueue, QUEUE_NAMES, type WebhookJobData } from '../lib/queues.js';
import { deliver } from '../services/WebhookService.js';
import { logger } from '../lib/logger.js';
import { registerWorkerShutdown } from './shutdown.js';

/**
 * Webhook delivery worker (36.D): runs in the worker process (like
 * storage cleanup), so outgoing requests do not leave from the web server.
 * Failure → the queue retries (5 attempts, exponential backoff).
 */
export const webhookWorker = jobQueue.work<WebhookJobData>(
  QUEUE_NAMES.WEBHOOKS,
  async (job) => deliver(job.data.webhookId, job.data.event, job.data.payload),
  { concurrency: 3 },
);

webhookWorker.on('completed', (job) =>
  logger.info(`[webhook.worker] ✓ ${job.data.event} → webhook ${job.data.webhookId}`),
);
webhookWorker.on('failed', (job, err) =>
  logger.warn({ err }, `[webhook.worker] ✗ ${job?.data.event} → webhook ${job?.data.webhookId}`),
);

export function startWebhookWorker(): void {
  webhookWorker.start();
  registerWorkerShutdown('webhook.worker', webhookWorker);
  logger.info('[webhook.worker] started.');
}
