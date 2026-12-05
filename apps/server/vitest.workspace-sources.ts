// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface PackageExports {
  exports?: Record<string, { '@review/source'?: string }>;
}

/**
 * Aliases every entry of `@review/<name>` (`.` and its subpaths such as `./testing`) to the file its
 * `@review/source` condition names. Exact matches: a prefix alias would turn
 * `@review/core-server/testing` into `…/src/index.ts/testing`.
 */
export function workspaceSources(names: readonly string[]): { find: RegExp; replacement: string }[] {
  return names.flatMap((name) => {
    const root = new URL(`../../packages/${name}/`, import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as PackageExports;
    return Object.entries(manifest.exports ?? {}).flatMap(([subpath, conditions]) => {
      const source = conditions['@review/source'];
      if (!source) return [];
      const specifier = `@review/${name}${subpath === '.' ? '' : subpath.slice(1)}`;
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
      return [{ find: new RegExp(`^${escaped}$`), replacement: fileURLToPath(new URL(source, root)) }];
    });
  });
}
