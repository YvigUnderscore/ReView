// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  EventBusClosedError,
  assertBusChannel,
  assertBusPayload,
  type BusMessageHandler,
  type BusSubscription,
  type EventBus,
} from './event-bus.js';

/**
 * An in-process `EventBus`: every bus connected to one hub sees the others' messages, as server
 * replicas sharing one database would. It serves tests, and a single-process installation that has
 * no one else to talk to.
 *
 * Delivery is deferred to a microtask, never synchronous inside `publish`, so a caller cannot come
 * to rely on a handler having run when `publish` returns: the database transport never allows it.
 */
export interface MemoryEventHub {
  connect(options?: MemoryEventBusOptions): EventBus;
}

export interface MemoryEventBusOptions {
  /** Told when a handler throws; the other handlers still get the message. */
  readonly onHandlerError?: (err: unknown, channel: string) => void;
}

interface Listener {
  readonly channel: string;
  readonly handler: BusMessageHandler;
  readonly onHandlerError: ((err: unknown, channel: string) => void) | undefined;
}

export function createMemoryEventHub(): MemoryEventHub {
  const listeners = new Set<Listener>();

  function deliver(channel: string, payload: string): void {
    for (const listener of [...listeners]) {
      if (listener.channel !== channel) continue;
      try {
        listener.handler(payload);
      } catch (err) {
        listener.onHandlerError?.(err, channel);
      }
    }
  }

  return {
    connect(options = {}): EventBus {
      const own = new Set<Listener>();
      let closed = false;
      return {
        // `async` so that a refused channel or payload rejects, as the database transport does.
        // eslint-disable-next-line @typescript-eslint/require-await -- rejects instead of throwing
        async publish(channel, payload) {
          if (closed) throw new EventBusClosedError();
          assertBusChannel(channel);
          assertBusPayload(channel, payload);
          queueMicrotask(() => {
            deliver(channel, payload);
          });
        },
        // eslint-disable-next-line @typescript-eslint/require-await -- rejects instead of throwing
        async subscribe(channel, handler): Promise<BusSubscription> {
          if (closed) throw new EventBusClosedError();
          assertBusChannel(channel);
          const listener: Listener = { channel, handler, onHandlerError: options.onHandlerError };
          own.add(listener);
          listeners.add(listener);
          return {
            unsubscribe() {
              own.delete(listener);
              listeners.delete(listener);
              return Promise.resolve();
            },
          };
        },
        close() {
          closed = true;
          for (const listener of own) listeners.delete(listener);
          own.clear();
          return Promise.resolve();
        },
      };
    },
  };
}
