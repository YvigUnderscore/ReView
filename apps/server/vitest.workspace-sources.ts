// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from 'node:url';

/** Aliases `@review/<name>` to `packages/<name>/src/index.ts`, the package's `@review/source` entry. */
export function workspaceSources(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    names.map((name) => [
      `@review/${name}`,
      fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url)),
    ]),
  );
}
