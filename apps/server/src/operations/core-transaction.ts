// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { type AnyOperation, operationDefiner } from '@review/core-server';
import type { Kysely } from 'kysely';
import type { Prisma } from '../generated/prisma/client.js';

/**
 * Tables Kysely writes, typed by hand until the Kysely codegen lands with the first table that needs
 * it (the event log, phase 2a step 6). Prisma stays the way to every other table.
 */
export type CoreDatabase = Record<string, never>;

/**
 * What a core operation's handler gets as `tx`: the one transaction the registry opened, seen through
 * Prisma and through Kysely. Both run on the same connection, so their writes commit together.
 */
export interface CoreTx {
  prisma: Prisma.TransactionClient;
  db: Kysely<CoreDatabase>;
}

/** Declares a core operation (`defineCoreOperation({ id: 'version.setStatus', ... })`). */
export const defineCoreOperation = operationDefiner<CoreTx>();

export type CoreOperation = AnyOperation<CoreTx>;
