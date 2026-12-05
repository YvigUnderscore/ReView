// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('../../lib/queues.js', () => ({
  jobQueue: { enqueue: add },
  QUEUE_NAMES: { OCIO_BAKE: 'ocio-bake' },
}));
vi.mock('../../lib/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { enqueueOcioBake } from './queue.js';
import { logger } from '../../lib/logger.js';

beforeEach(() => {
  vi.clearAllMocks();
  add.mockResolvedValue(undefined);
});

describe('enqueueOcioBake', () => {
  it('uses a deterministic job id, so asking twice for the same bake queues one job', async () => {
    await enqueueOcioBake({ configId: 'aces-1.3', display: 'sRGB', view: 'ACES 1.0 SDR-video' });
    await enqueueOcioBake({ configId: 'aces-1.3' });

    expect(add).toHaveBeenNthCalledWith(1, 'ocio-bake', expect.objectContaining({ configId: 'aces-1.3' }), {
      name: 'bake',
      key: 'aces-1.3:sRGB:ACES 1.0 SDR-video',
    });
    expect(add).toHaveBeenNthCalledWith(
      2,
      'ocio-bake',
      { configId: 'aces-1.3' },
      { name: 'bake', key: 'aces-1.3:*:*' },
    );
  });

  /** Installing a config must succeed even when Redis is unreachable: the viewer falls back on demand. */
  it('never throws when the queue is unreachable, and logs it', async () => {
    add.mockRejectedValue(new Error('connect ECONNREFUSED'));

    await expect(enqueueOcioBake({ configId: 'aces-1.3' })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ configId: 'aces-1.3' }),
      'ocio bake: enqueue failed',
    );
  });
});
