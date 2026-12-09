// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { legacyMasterKey, type MediaOriginalMeta } from '../mediaOriginal.js';
import { prisma } from '../prisma.js';
import type { NotInBackupMedia } from './not-in-backup.js';

/** Media flagged `notInBackup`, with the keys of their original. */
export async function readNotInBackupMedia(): Promise<NotInBackupMedia[]> {
  const rows = await prisma.mediaFile.findMany({
    where: { notInBackup: true },
    select: {
      id: true,
      storageKey: true,
      metadata: true,
      imageSequence: { select: { storagePrefix: true } },
    },
  });
  return rows.map((m) => ({
    id: m.id,
    storageKey: m.storageKey,
    masterKey: legacyMasterKey((m.metadata ?? {}) as MediaOriginalMeta),
    sequencePrefix: m.imageSequence?.storagePrefix ?? null,
  }));
}
