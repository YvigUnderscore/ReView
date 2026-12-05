// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from 'zod';

/** Zod shapes shared by the folder and media operations (answers and event payloads). */

export const folderRecord = z.object({
  id: z.number(),
  projectId: z.number(),
  parentId: z.number().nullable(),
  path: z.string(),
  name: z.string(),
  order: z.number(),
  createdById: z.number().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullable(),
});

export const mediaRecord = z.object({
  id: z.number(),
  projectId: z.number(),
  folderId: z.number(),
  name: z.string(),
  order: z.number(),
  headVersionId: z.number().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullable(),
});

/** What a trash or a restore changed; one batch id ties together the rows trashed at once. */
export const treeBatch = z.object({
  batchId: z.uuid(),
  folderIds: z.array(z.number()),
  mediaIds: z.array(z.number()),
  versionIds: z.array(z.number()),
});

/** A path parameter naming the target (`/api/folders/:id`). */
export const targetId = z.coerce.number().int().positive();
