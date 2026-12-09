// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it } from 'vitest';
import {
  BusPayloadTooLargeError,
  EVENT_BUS_MAX_PAYLOAD_BYTES,
  EventBusClosedError,
  InvalidBusChannelError,
  type EventBus,
} from './event-bus.js';

/**
 * The `EventBus` contract: the behaviour every adapter shares, run against each of them (the
 * in-memory hub here, PostgreSQL in `integration/event-bus-pg.itest.ts`). Each `create()` stands
 * for another process of the same installation.
 */
export interface EventBusHarness {
  /** A fresh bus on the shared transport; the suite closes it after each test. */
  create(): Promise<EventBus>;
}

const POLL_MS = 10;
const WAIT_MS = 10_000;
/** How long a message that must not arrive is given to show up anyway. */
const SILENCE_MS = 200;

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let channelSerial = 0;

/** A channel of its own per test, so a slow message of one test never lands in the next. */
function channel(): string {
  channelSerial += 1;
  return `contract:${String(process.pid)}:${Date.now().toString(36)}:${String(channelSerial)}`;
}

export function describeEventBusContract(adapterName: string, harness: EventBusHarness): void {
  describe(`EventBus contract: ${adapterName}`, () => {
    const opened: EventBus[] = [];

    async function open(): Promise<EventBus> {
      const bus = await harness.create();
      opened.push(bus);
      return bus;
    }

    afterEach(async () => {
      for (const bus of opened.splice(0)) await bus.close();
    });

    it('delivers a message to the other processes and to the publisher itself', async () => {
      const [a, b] = [await open(), await open()];
      const ch = channel();
      const onA: string[] = [];
      const onB: string[] = [];
      await a.subscribe(ch, (p) => onA.push(p));
      await b.subscribe(ch, (p) => onB.push(p));

      await a.publish(ch, 'hello');
      await waitFor(() => onA.length === 1 && onB.length === 1, 'both deliveries');
      expect(onA).toEqual(['hello']);
      expect(onB).toEqual(['hello']);
    });

    it("keeps one publisher's messages in order on a channel", async () => {
      const [a, b] = [await open(), await open()];
      const ch = channel();
      const seen: string[] = [];
      await b.subscribe(ch, (p) => seen.push(p));
      const sent = Array.from({ length: 40 }, (_, i) => String(i));
      for (const p of sent) await a.publish(ch, p);
      await waitFor(() => seen.length === sent.length, 'all messages');
      expect(seen).toEqual(sent);
    });

    it('carries any text unchanged, multi-byte characters and the empty string included', async () => {
      const [a, b] = [await open(), await open()];
      const ch = channel();
      const seen: string[] = [];
      await b.subscribe(ch, (p) => seen.push(p));
      const payloads = ['', '{"a":1}', 'émoji 🎬 「レビュー」', "quote ' and \\ backslash"];
      for (const p of payloads) await a.publish(ch, p);
      await waitFor(() => seen.length === payloads.length, 'every payload');
      expect(seen).toEqual(payloads);
    });

    it('carries a payload larger than a database notification holds', async () => {
      const [a, b] = [await open(), await open()];
      const ch = channel();
      const seen: string[] = [];
      await b.subscribe(ch, (p) => seen.push(p));
      const large = JSON.stringify({ items: 'ü'.repeat(12_000) });
      await a.publish(ch, 'before');
      await a.publish(ch, large);
      await a.publish(ch, 'after');
      await waitFor(() => seen.length === 3, 'the large payload and its neighbours');
      expect(seen[0]).toBe('before');
      expect(seen[1]).toBe(large);
      expect(seen[2]).toBe('after');
    });

    it('refuses a payload over the port limit', async () => {
      const a = await open();
      const tooLarge = 'x'.repeat(EVENT_BUS_MAX_PAYLOAD_BYTES + 1);
      await expect(a.publish(channel(), tooLarge)).rejects.toBeInstanceOf(BusPayloadTooLargeError);
    });

    it('refuses a channel name that is not a lowercase identifier', async () => {
      const a = await open();
      await expect(a.publish('Upper', 'x')).rejects.toBeInstanceOf(InvalidBusChannelError);
      await expect(a.subscribe('has space', () => undefined)).rejects.toBeInstanceOf(InvalidBusChannelError);
      await expect(a.publish('x'.repeat(64), 'x')).rejects.toBeInstanceOf(InvalidBusChannelError);
    });

    it('delivers only on the channel the message was published on', async () => {
      const [a, b] = [await open(), await open()];
      const [quiet, loud] = [channel(), channel()];
      const onQuiet: string[] = [];
      const onLoud: string[] = [];
      await b.subscribe(quiet, (p) => onQuiet.push(p));
      await b.subscribe(loud, (p) => onLoud.push(p));
      await a.publish(loud, 'x');
      await waitFor(() => onLoud.length === 1, 'the loud channel');
      await pause(SILENCE_MS);
      expect(onQuiet).toEqual([]);
    });

    it('stops one handler on unsubscribe and keeps the others of the channel', async () => {
      const [a, b] = [await open(), await open()];
      const ch = channel();
      const gone: string[] = [];
      const kept: string[] = [];
      const subscription = await b.subscribe(ch, (p) => gone.push(p));
      await b.subscribe(ch, (p) => kept.push(p));
      await subscription.unsubscribe();
      await a.publish(ch, 'x');
      await waitFor(() => kept.length === 1, 'the kept handler');
      expect(gone).toEqual([]);
    });

    it('still delivers to the other handlers when one throws', async () => {
      const [a, b] = [await open(), await open()];
      const ch = channel();
      const seen: string[] = [];
      await b.subscribe(ch, () => {
        throw new Error('handler failure');
      });
      await b.subscribe(ch, (p) => seen.push(p));
      await a.publish(ch, 'first');
      await a.publish(ch, 'second');
      await waitFor(() => seen.length === 2, 'both messages');
      expect(seen).toEqual(['first', 'second']);
    });

    it('refuses to publish once closed and delivers nothing more to a closed bus', async () => {
      const [a, b] = [await open(), await open()];
      const ch = channel();
      const onB: string[] = [];
      const onA: string[] = [];
      await b.subscribe(ch, (p) => onB.push(p));
      await a.subscribe(ch, (p) => onA.push(p));
      await b.close();
      await expect(b.publish(ch, 'x')).rejects.toBeInstanceOf(EventBusClosedError);
      await a.publish(ch, 'after close');
      await waitFor(() => onA.length === 1, 'the open bus');
      await pause(SILENCE_MS);
      expect(onB).toEqual([]);
    });
  });
}
