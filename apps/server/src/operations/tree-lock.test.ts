// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOLDER_TREE_LOCK_KEY } from '@review/core-server';
import { describe, expect, it } from 'vitest';

const MIGRATION = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../prisma/migrations/20261204070000_core_folder_tree_lock/migration.sql',
);

describe('folder tree lock', () => {
  it('is the same key in the path trigger as in the operations', () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    expect(sql).toContain(`pg_advisory_xact_lock(${String(FOLDER_TREE_LOCK_KEY)}, NEW."project_id")`);
  });
});
