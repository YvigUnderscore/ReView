// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router } from 'express';
import { z } from 'zod';
import type { JobRecord } from '@review/core-server';
import { Role } from '../generated/prisma/client.js';
import { authenticate, requireUser } from '../middleware/auth.js';
import { requireRole } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import { jobQueue, QUEUE_LABELS, type QueueLabel } from '../lib/queues.js';
import { logAudit } from '../services/AuditService.js';
import { badRequest, notFound } from '../lib/errors.js';

/** Jobs dashboard (37.C), mounted under /api/admin/jobs (admin). */
const router = Router();
router.use(authenticate, requireRole(Role.ADMIN));

/** Dashboard key → queue name: every queue, under its metrics label (`media` is `media-processing`). */
const QUEUES = Object.fromEntries(
  Object.entries(QUEUE_LABELS).map(([label, definition]) => [label, definition.name]),
) as Record<QueueLabel, string>;

const QUEUE_KEYS = Object.keys(QUEUES) as [QueueLabel, ...QueueLabel[]];

/** Failed jobs deleted per clean-up request. */
const CLEAN_FAILED_MAX = 1000;

const queueParam = z.object({ queue: z.enum(QUEUE_KEYS) });

const jobView = (j: JobRecord) => ({
  id: j.id || null,
  name: j.name,
  data: j.data,
  failedReason: j.failedReason,
  attemptsMade: j.attemptsMade,
  createdAt: j.createdAt?.toISOString() ?? null,
});

// GET /api/admin/jobs — counters per queue + recent jobs (active, waiting, failed)
router.get('/', async (_req, res) => {
  const queues = await Promise.all(
    Object.entries(QUEUES).map(async ([key, queue]) => {
      const counts = await jobQueue.counts(queue);
      const [failed, active, waiting] = await Promise.all([
        jobQueue.list(queue, ['failed'], { limit: 20 }),
        jobQueue.list(queue, ['active'], { limit: 10, ascending: true }),
        jobQueue.list(queue, ['waiting', 'delayed'], { limit: 10, ascending: true }),
      ]);
      return {
        key,
        counts,
        failed: failed.map(jobView),
        active: active.map(jobView),
        waiting: waiting.map(jobView),
      };
    }),
  );
  res.json({ queues });
});

// POST /api/admin/jobs/:queue/:id/retry — re-runs a failed job
router.post(
  '/:queue/:id/retry',
  validate({ params: queueParam.extend({ id: z.string().max(100) }) }),
  async (req, res) => {
    const queue = QUEUES[String(req.params.queue) as QueueLabel];
    const job = await jobQueue.getJob(queue, String(req.params.id));
    if (!job) throw notFound('Job not found');
    const outcome = await jobQueue.retry(queue, job.id);
    if (outcome === 'not-found') throw notFound('Job not found');
    if (outcome === 'not-failed') throw badRequest('Only a failed job can be retried');
    logAudit({
      userId: requireUser(req).id,
      action: 'JOB_RETRY',
      entityType: 'Job',
      metadata: { queue: req.params.queue, id: job.id, name: job.name },
    });
    res.json({ retried: true });
  },
);

// POST /api/admin/jobs/:queue/clean-failed — purges the failed jobs of the queue
router.post('/:queue/clean-failed', validate({ params: queueParam }), async (req, res) => {
  const removed = await jobQueue.cleanFailed(
    QUEUES[String(req.params.queue) as QueueLabel],
    CLEAN_FAILED_MAX,
  );
  logAudit({
    userId: requireUser(req).id,
    action: 'JOBS_CLEAN_FAILED',
    entityType: 'Job',
    metadata: { queue: req.params.queue, removed },
  });
  res.json({ removed });
});

export default router;
