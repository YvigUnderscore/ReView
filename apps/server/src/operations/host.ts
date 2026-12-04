// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  appendEvent,
  type EventLogTransaction,
  kyselyOnTransaction,
  type OperationHost,
} from '@review/core-server';
import type { PrismaClient, Role } from '../generated/prisma/client.js';
import { logger } from '../lib/logger.js';
import { hasScope, type Scope } from '../lib/apiScopes.js';
import { projectAccessError, resolveProjectAccess } from '../middleware/rbac.js';
import type { CoreDatabase, CoreTx } from './core-transaction.js';

/**
 * The core server's side of the operation registry: Prisma's interactive transaction (one connection
 * from the `pg` adapter's pool) with a Kysely bound to it, V2's scopes, and V2's project guard.
 *
 * The project guard reads memberships through the shared client, outside the operation's
 * transaction: a read of rows the operation does not write, as every V2 route does today.
 */
export function prismaOperationHost(prisma: PrismaClient): OperationHost<CoreTx> {
  return {
    transaction: (work) =>
      prisma.$transaction((tx) => work({ prisma: tx, db: kyselyOnTransaction<CoreDatabase>(tx) })),
    // The registry refuses any operation whose scope is not one of `ALL_SCOPES`.
    hasScope: (granted, required) => hasScope(granted, required as Scope),
    assertProjectAccess: async (caller, projectId, intent) => {
      // The caller's role came from the account row (`resolveAuthorization`): it is a `Role`.
      const outcome = await resolveProjectAccess(caller.userId, caller.role as Role, projectId, { intent });
      if (outcome !== 'granted') throw projectAccessError(outcome, intent);
    },
    appendEvent: async (tx, event) => {
      await appendEvent(tx.db, event);
    },
    // The change is committed: a failed notification or socket push is logged, never answered as a
    // failure of the action itself (V2's routes answered 500 for a decision already recorded).
    afterCommitFailed: (error, operationId) => {
      logger.error({ err: error, operationId }, 'An effect queued after commit failed');
    },
  };
}

/** A transaction for event-log consumers: Prisma's, seen through Kysely only. */
export function eventLogTransaction(prisma: PrismaClient): EventLogTransaction {
  return (work) => prisma.$transaction((tx) => work(kyselyOnTransaction<CoreDatabase>(tx)));
}
