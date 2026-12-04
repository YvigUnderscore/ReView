// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // `@review/contracts` is read from its sources (its `@review/source` entry): no build of it first.
  resolve: {
    alias: { '@review/contracts': fileURLToPath(new URL('../contracts/src/index.ts', import.meta.url)) },
  },
  // Tests compile into `dist` with the package (type-checked by `tsc -b`); only the sources run.
  test: { include: ['src/**/*.test.ts'] },
});
