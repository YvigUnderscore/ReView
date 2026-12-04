// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOLDER_TREE_LOCK_KEY } from '@review/core-server';
import { describe, expect, it } from 'vitest';

const migration = (name: string) =>
  readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      `../../prisma/migrations/${name}/migration.sql`,
    ),
    'utf8',
  );

describe('folder tree lock', () => {
  it('is the same key in the path trigger as in the operations', () => {
    expect(migration('20261204070000_core_folder_tree_lock')).toContain(
      `pg_advisory_xact_lock(${String(FOLDER_TREE_LOCK_KEY)}, NEW."project_id")`,
    );
  });

  it('is the same key in the pipeline mirror as in the operations', () => {
    expect(migration('20261204080000_core_pipeline_tree_mirror')).toContain(
      `pg_advisory_xact_lock(${String(FOLDER_TREE_LOCK_KEY)}, p_project)`,
    );
  });
});
