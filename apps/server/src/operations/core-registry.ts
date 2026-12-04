// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { OperationRegistry } from '@review/core-server';
import { ALL_SCOPES } from '../lib/apiScopes.js';
import { CORE_EVENT_TYPES } from './core-events.js';
import type { CoreOperation, CoreTx } from './core-transaction.js';
import { FOLDER_OPERATIONS } from './folder-operations.js';
import { MEDIA_OPERATIONS } from './media-operations.js';
import { versionSetStatus } from './version-set-status.js';

/**
 * The core's domain actions, in the order of the API reference. Each one left its Express route in
 * the change that moved it here.
 */
export const CORE_OPERATIONS: readonly CoreOperation[] = [
  versionSetStatus,
  ...FOLDER_OPERATIONS,
  ...MEDIA_OPERATIONS,
];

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
