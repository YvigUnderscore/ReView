// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { prisma } from '../prisma.js';
import type { PendingDeletion, PendingDeletionLedger } from './delayed-deletion.js';

/** Pending deletions kept in the `pending_object_deletion` table. */
export const prismaDeletionLedger: PendingDeletionLedger = {
  async record(entries) {
    await prisma.pendingObjectDeletion.createMany({
      data: entries.map((e) => ({ key: e.key, isPrefix: e.isPrefix })),
    });
  },
  due(cutoff, limit): Promise<PendingDeletion[]> {
    return prisma.pendingObjectDeletion.findMany({
      where: { requestedAt: { lte: cutoff } },
      orderBy: { id: 'asc' },
      take: limit,
    });
  },
  async settle(ids) {
    if (ids.length === 0) return;
    await prisma.pendingObjectDeletion.deleteMany({ where: { id: { in: [...ids] } } });
  },
};
