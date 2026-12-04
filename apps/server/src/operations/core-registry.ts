// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { OperationRegistry } from '@review/core-server';
import { ALL_SCOPES } from '../lib/apiScopes.js';
import { CORE_EVENT_TYPES } from './core-events.js';
import type { CoreOperation, CoreTx } from './core-transaction.js';

/**
 * The core's domain actions, in the order of the API reference. Empty until the phase 2a pilot moves
 * the first V2 action here; each one then leaves its Express route in the same change.
 */
export const CORE_OPERATIONS: readonly CoreOperation[] = [];

/** Operations and event types a test adds to the core's own. */
export interface RegistryExtras {
  operations?: readonly CoreOperation[];
  eventTypes?: readonly string[];
}

/** The registry the server serves: the core's operations and event types, plus any a test adds. */
export function buildOperationRegistry(extras: RegistryExtras = {}): OperationRegistry<CoreTx> {
  return new OperationRegistry<CoreTx>({
    knownScopes: ALL_SCOPES,
    knownEventTypes: [...CORE_EVENT_TYPES, ...(extras.eventTypes ?? [])],
  }).register(...CORE_OPERATIONS, ...(extras.operations ?? []));
}
