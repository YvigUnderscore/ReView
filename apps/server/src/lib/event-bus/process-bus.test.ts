// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryEventHub, type EventBus } from '@review/core-server';

const { pools, ensureSchema, shutdownTasks } = vi.hoisted(() => ({
  pools: [] as { end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> }[],
  ensureSchema: vi.fn(() => Promise.resolve()),
  shutdownTasks: [] as { name: string; run: () => Promise<void> }[],
}));

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn(function FakePool() {
      const pool = { end: vi.fn(() => Promise.resolve()), on: vi.fn() };
      pools.push(pool);
      return pool;
    }),
  },
}));
vi.mock('./pg-event-bus.js', () => ({
  ensureEventBusSchema: ensureSchema,
  createPgEventBus: vi.fn(() => createMemoryEventHub().connect()),
}));
vi.mock('../gracefulShutdown.js', () => ({
  SHUTDOWN_PHASE: { DISCONNECT: 20 },
  registerShutdownTask: (task: { name: string; run: () => Promise<void> }) => shutdownTasks.push(task),
}));

import {
  __eventBusTesting,
  closeEventBus,
  eventBusPool,
  installEventBus,
  publishBus,
  startEventBus,
  subscribeBus,
} from './process-bus.js';

afterEach(async () => {
  await __eventBusTesting.reset();
});

/** Lets the memory hub hand over what was published (it delivers on a microtask). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('process event bus', () => {
  it('publishes nothing as long as the transport is not armed', async () => {
    const hub = createMemoryEventHub();
    const seen: string[] = [];
    const observer = hub.connect();
    await observer.subscribe('canal', (p) => seen.push(p));

    await publishBus('canal', 'a');
    installEventBus(hub.connect());
    await publishBus('canal', 'b');
    await settle();
    expect(seen).toEqual(['b']);
  });

  it('opens the subscriptions registered before arming once the transport is armed', async () => {
    const hub = createMemoryEventHub();
    const handler = vi.fn();
    subscribeBus('early', handler);
    installEventBus(hub.connect());
    await settle();
    await hub.connect().publish('early', 'x');
    await settle();
    expect(handler).toHaveBeenCalledWith('x');
  });

  it('delivers a message to all the handlers of the channel, and to them only', () => {
    const a = vi.fn();
    const b = vi.fn();
    const other = vi.fn();
    subscribeBus('c1', a);
    subscribeBus('c1', b);
    subscribeBus('c2', other);
    __eventBusTesting.deliver('c1', 'charge');
    expect(a).toHaveBeenCalledWith('charge');
    expect(b).toHaveBeenCalledWith('charge');
    expect(other).not.toHaveBeenCalled();
  });

  it('a handler that throws does not prevent the following ones from being served', () => {
    const next = vi.fn();
    subscribeBus('c', () => {
      throw new Error('boom');
    });
    subscribeBus('c', next);
    __eventBusTesting.deliver('c', 'x');
    expect(next).toHaveBeenCalledOnce();
  });

  it('never fails the caller when the transport refuses a message', async () => {
    const failing: EventBus = {
      publish: () => Promise.reject(new Error('database down')),
      subscribe: () => Promise.reject(new Error('database down')),
      close: () => Promise.resolve(),
    };
    subscribeBus('c', vi.fn());
    installEventBus(failing);
    await expect(publishBus('c', 'x')).resolves.toBeUndefined();
  });

  it('arms the database transport once, with its pool, its schema and its shutdown task', async () => {
    expect(eventBusPool()).toBeNull();
    startEventBus();
    startEventBus();
    expect(pools).toHaveLength(1);
    expect(eventBusPool()).toBe(pools[0]);
    expect(ensureSchema).toHaveBeenCalledOnce();
    expect(shutdownTasks.map((t) => t.name)).toEqual(['event-bus']);

    await closeEventBus();
    expect(pools[0]?.end).toHaveBeenCalledOnce();
    expect(eventBusPool()).toBeNull();
  });

  it('logs a schema setup failure without failing the start', async () => {
    ensureSchema.mockRejectedValueOnce(new Error('permission denied'));
    expect(() => {
      startEventBus();
    }).not.toThrow();
    await closeEventBus();
  });

  it('records publications for tests', async () => {
    const published = __eventBusTesting.record();
    await publishBus('c', 'x');
    expect(published).toEqual([{ channel: 'c', payload: 'x' }]);
  });
});
