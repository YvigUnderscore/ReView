// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describeJobQueueContract } from '@review/core-server/testing';
import { afterAll } from 'vitest';
import { createBullmqJobQueue } from '../lib/bullmqJobQueue.js';
import { createRedisClient, redisConnectionOptions } from '../lib/redis.js';

/**
 * The `JobQueue` contract on the BullMQ adapter, against the integration Redis. The pg-boss adapter
 * (phase 3 step 2) runs the same suite: what passes here is what the switch must keep.
 */
describeJobQueueContract('BullMQ', {
  create: () => Promise.resolve(createBullmqJobQueue({ connection: redisConnectionOptions })),
});

/** Every contract queue is named `contract-…`: drop their keys so the suite leaves Redis as it found it. */
afterAll(async () => {
  const redis = createRedisClient('itest-cleanup');
  try {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'bull:contract-*', 'COUNT', 500);
      if (keys.length > 0) await redis.del(...keys);
      cursor = next;
    } while (cursor !== '0');
  } finally {
    await redis.quit();
  }
});
