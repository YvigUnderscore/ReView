// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The `EventBus` port: short-lived messages between the processes of one installation (server
 * replicas, workers), such as job progress, presence changes or a revoked session.
 *
 * It is not the event log: nothing is stored, a process that is not listening when a message goes
 * out never sees it, and a consumer that must not miss anything reads the state again instead. The
 * server runs it on PostgreSQL `LISTEN/NOTIFY`; the shared behaviour is pinned by the contract suite
 * exported from `@review/core-server/testing`, which every adapter runs.
 */

/** Called once per message, with the payload exactly as it was published. */
export type BusMessageHandler = (payload: string) => void;

export interface BusSubscription {
  /** Stops delivery to this handler; other handlers of the channel keep theirs. */
  unsubscribe(): Promise<void>;
}

export interface EventBus {
  /**
   * Sends a message to every live subscription of the channel, in this process and in the others,
   * the publisher's own included. Messages from one publisher on one channel arrive in order.
   * Rejects when the transport refuses the message; it never waits for the receivers.
   */
  publish(channel: string, payload: string): Promise<void>;
  /** Resolves once the subscription is live: a message published after that reaches the handler. */
  subscribe(channel: string, handler: BusMessageHandler): Promise<BusSubscription>;
  /** Stops every subscription and releases the connections. Publishing afterwards rejects. */
  close(): Promise<void>;
}

/**
 * Channel names are lowercase identifiers with `:`, `.`, `_` or `-` separators, at most 63
 * bytes: the longest name PostgreSQL keeps whole.
 */
const CHANNEL_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,62}$/;

/**
 * Largest payload the port accepts, in bytes. A bus message says that something changed, it does
 * not carry the thing: anything bigger belongs in a table the receivers read.
 */
export const EVENT_BUS_MAX_PAYLOAD_BYTES = 1_048_576;

export class InvalidBusChannelError extends Error {
  constructor(readonly channel: string) {
    super('Event bus channel names are lowercase identifiers of at most 63 characters');
    this.name = 'InvalidBusChannelError';
  }
}

export class BusPayloadTooLargeError extends Error {
  constructor(
    readonly channel: string,
    readonly bytes: number,
  ) {
    super(`Event bus payloads are limited to ${String(EVENT_BUS_MAX_PAYLOAD_BYTES)} bytes`);
    this.name = 'BusPayloadTooLargeError';
  }
}

export class EventBusClosedError extends Error {
  constructor() {
    super('The event bus is closed');
    this.name = 'EventBusClosedError';
  }
}

export function assertBusChannel(channel: string): void {
  if (!CHANNEL_PATTERN.test(channel)) throw new InvalidBusChannelError(channel);
}

/** Size of the payload as the transport counts it (UTF-8 bytes, not characters). */
export function busPayloadBytes(payload: string): number {
  return new TextEncoder().encode(payload).byteLength;
}

export function assertBusPayload(channel: string, payload: string): void {
  const bytes = busPayloadBytes(payload);
  if (bytes > EVENT_BUS_MAX_PAYLOAD_BYTES) throw new BusPayloadTooLargeError(channel, bytes);
}
