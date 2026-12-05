// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Keeps the S3 SDK behind the `BlobStore` port.
 *
 * Every object write and deletion goes through `apps/server/src/lib/blob-store` so that storage rules
 * (delayed deletion, kept originals, objects left out of a backup) live in one place. A module that
 * imports `@aws-sdk/*` on its own would bypass them silently; this check fails the suite instead.
 *
 * Allowed: the S3 adapter itself and its unit tests (which mock the SDK by module name), and this
 * check with its test, which name the SDK to find it.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');

/** Files that may name the SDK: the adapter, its own tests, and this check with its test. */
export const ALLOWED = [
  /^apps\/server\/src\/lib\/blob-store\/s3-blob-store(\.[\w-]+)?\.test\.ts$/,
  /^apps\/server\/src\/lib\/blob-store\/s3-blob-store\.ts$/,
  /^scripts\/check-blob-store-boundary(\.test)?\.mjs$/,
];

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** `import … from '@aws-sdk/x'`, `import('@aws-sdk/x')`, `require('@aws-sdk/x')`, `vi.mock('@aws-sdk/x')`, `export … from`. */
const SDK_REFERENCE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bmock\s*\(\s*|^\s*import\s+)['"]@aws-sdk\//gm;

/** Violations in a set of `{ path, text }` files (paths relative to the repository, `/` separators). */
export function findViolations(files) {
  const out = [];
  for (const { path, text } of files) {
    if (!SOURCE.test(path) || ALLOWED.some((re) => re.test(path))) continue;
    for (const match of text.matchAll(SDK_REFERENCE)) {
      const line = text.slice(0, match.index).split('\n').length;
      out.push({ path, line });
    }
  }
  return out;
}

function main() {
  const paths = execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      'apps',
      'packages',
      'scripts',
      'clients',
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
    },
  )
    .split('\0')
    .filter((p) => SOURCE.test(p) && !p.includes('/generated/'));
  const files = paths.map((path) => ({ path, text: readFileSync(resolve(ROOT, path), 'utf8') }));
  const violations = findViolations(files);
  for (const v of violations)
    console.log(`${v.path}:${v.line}  imports @aws-sdk/* outside the BlobStore S3 adapter`);
  if (violations.length > 0) {
    console.log(
      '\x1b[0;31m✗ the S3 SDK is used only in apps/server/src/lib/blob-store/s3-blob-store.ts\x1b[0m',
    );
    process.exit(1);
  }
  console.log(`\x1b[0;32m✓ S3 SDK confined to the BlobStore adapter (${files.length} files scanned)\x1b[0m`);
}

// Importable for the tests; only runs when called directly.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
