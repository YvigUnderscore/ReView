// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/queues.js', () => ({ jobQueue: {}, QUEUE_NAMES: { SHOTGRID: 'shotgrid' } }));
vi.mock('./ShotgridSyncService.js', () => ({ listActiveConnections: vi.fn() }));

const { pollPeriodMs } = await import('./ShotgridSchedule.js');

describe('pollPeriodMs', () => {
  it('keeps a period of a minute or more as set', () => {
    expect(pollPeriodMs(60)).toBe(60_000);
    expect(pollPeriodMs(90)).toBe(90_000);
    expect(pollPeriodMs(3600)).toBe(3_600_000);
  });

  it('rounds a period under a minute down to one that divides a minute', () => {
    expect(pollPeriodMs(59)).toBe(30_000);
    expect(pollPeriodMs(30)).toBe(30_000);
    expect(pollPeriodMs(25)).toBe(20_000);
    expect(pollPeriodMs(15)).toBe(15_000);
    // Below the settings' floor: never slower than the fastest period the queue keeps.
    expect(pollPeriodMs(10)).toBe(15_000);
  });
});
