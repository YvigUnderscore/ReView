// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { JobAbortedError, onJobAbort, withJobSignal } from './jobSignal.js';

describe('job signal', () => {
  it('does nothing outside a job', () => {
    const stop = vi.fn();
    onJobAbort(stop)();
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops a process once when its job is aborted, across awaits', async () => {
    const controller = new AbortController();
    const stop = vi.fn();
    await withJobSignal(controller.signal, async () => {
      await Promise.resolve();
      onJobAbort(stop);
    });
    controller.abort();
    controller.abort();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('stops at once a process started after the abort', async () => {
    const controller = new AbortController();
    controller.abort();
    const stop = vi.fn();
    await withJobSignal(controller.signal, () => Promise.resolve(onJobAbort(stop)));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('forgets a process that ended on its own', async () => {
    const controller = new AbortController();
    const stop = vi.fn();
    await withJobSignal(controller.signal, () => {
      onJobAbort(stop)();
      return Promise.resolve();
    });
    controller.abort();
    expect(stop).not.toHaveBeenCalled();
  });

  it('names the step whose process was killed', () => {
    const error = new JobAbortedError('proxy');
    expect(error.label).toBe('proxy');
    expect(error.name).toBe('JobAbortedError');
  });
});
