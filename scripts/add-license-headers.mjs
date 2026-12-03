// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SPDX licence headers — writing and checking.
 *
 *   node scripts/add-license-headers.mjs           # adds the missing headers
 *   node scripts/add-license-headers.mjs --check   # writes nothing, fails if any is missing
 *
 * Idempotent: a file that already has a header is never touched. The --check mode is called by
 * scripts/validate.sh, which guarantees that no source file ships without its licence.
 *
 * The file's line endings are preserved (sources are CRLF under Windows, and prettier runs with
 * endOfLine "auto": injecting LF would trigger a full rewrite of the file).
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COPYRIGHT = 'SPDX-FileCopyrightText: 2026 Yvig Bidon';
export const LICENSE_ID = 'SPDX-License-Identifier: AGPL-3.0-or-later';

/**
 * Folders under another licence than the AGPL: the plugin SDK and the contracts are Apache-2.0,
 * so a plugin under any licence can use them (each folder carries its own LICENSE file).
 */
const APACHE_DIRS = ['packages/sdk/', 'packages/contracts/'];
const APACHE_ID = 'SPDX-License-Identifier: Apache-2.0';

/** Licence identifier a file must carry, from its path relative to the repository root. */
export function licenseIdFor(relativePath) {
  const posix = relativePath.replaceAll('\\', '/');
  return APACHE_DIRS.some((dir) => posix.startsWith(dir)) ? APACHE_ID : LICENSE_ID;
}

/** `SPDX-License-Identifier: …` line of the header, or null when the file has none. */
export function declaredLicenseId(content) {
  const line = content.split(/\r?\n/, 15).find((l) => l.includes('SPDX-License-Identifier'));
  const match = line?.match(/SPDX-License-Identifier: [^\s*]+/);
  return match ? match[0] : null;
}

/** Scanned roots, relative to the repository root. */
export const ROOTS = [
  'apps/server/src',
  'apps/server/scripts',
  'apps/server/prisma',
  'apps/web/src',
  'apps/web/scripts',
  'apps/web/e2e',
  'packages',
  'scripts',
];

/** Configuration files at the package roots (outside the roots above). */
export const EXTRA_FILES = [
  'apps/server/prisma.config.ts',
  'apps/server/vitest.config.ts',
  'apps/server/vitest.integration.config.ts',
  'apps/web/eslint.config.js',
  'apps/web/playwright.config.ts',
  'apps/web/tailwind.config.js',
  'apps/web/vite.config.js',
  'apps/web/vitest.config.ts',
  'apps/web/vitest.setup.ts',
];

/** Directories never scanned (dependencies, artefacts, generated code). */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'generated', 'migrations']);

const SLASH_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.prisma']);
const HASH_EXT = new Set(['.sh', '.py']);
/** Types without line comments: the header is written as one-line block comments. */
const BLOCK_EXT = new Set(['.css']);

/** Comment prefix matching the extension, or null if the type is ignored. */
export function commentPrefix(ext) {
  if (SLASH_EXT.has(ext)) return '//';
  if (HASH_EXT.has(ext)) return '#';
  if (BLOCK_EXT.has(ext)) return '/*';
  return null;
}

/** Comment closing — empty for types commented line by line. */
export function commentSuffix(ext) {
  return BLOCK_EXT.has(ext) ? ' */' : '';
}

/** True if the SPDX header is already present in the first lines. */
export function hasHeader(content) {
  return content.split(/\r?\n/, 15).some((line) => line.includes('SPDX-License-Identifier'));
}

/** Dominant line ending of the file (that of its first line). */
export function detectEol(content) {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Returns the content with the header. The shebang stays on the first line; the header slots in
 * right after it. Returns the content unchanged if it already carries a header.
 */
export function withHeader(content, ext, licenseId = LICENSE_ID) {
  const prefix = commentPrefix(ext);
  if (!prefix || hasHeader(content)) return content;

  const eol = detectEol(content);
  const suffix = commentSuffix(ext);
  const header = `${prefix} ${COPYRIGHT}${suffix}${eol}${prefix} ${licenseId}${suffix}${eol}`;
  const lines = content.split(eol);

  if (lines[0]?.startsWith('#!')) {
    const rest = lines.slice(1).join(eol);
    const spacer = rest.startsWith(eol) || rest === '' ? '' : eol;
    return `${lines[0]}${eol}${header}${spacer}${rest}`;
  }
  const spacer = content.startsWith(eol) || content === '' ? '' : eol;
  return `${header}${spacer}${content}`;
}

/** Recursive list of the eligible files under `dir`. */
async function collect(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await collect(full, out);
    } else if (commentPrefix(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

/** All the repository's source files that must carry the header. */
export async function listSourceFiles(repoRoot) {
  const files = [];
  for (const root of ROOTS) await collect(path.join(repoRoot, root), files);
  for (const extra of EXTRA_FILES) files.push(path.join(repoRoot, extra));
  return files.sort();
}

async function main() {
  const check = process.argv.includes('--check');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files = await listSourceFiles(repoRoot);

  const touched = [];
  const mismatched = [];
  for (const file of files) {
    let content;
    try {
      content = await readFile(file, 'utf8');
    } catch {
      continue; // fichier optionnel absent (EXTRA_FILES)
    }
    const relative = path.relative(repoRoot, file).replaceAll('\\', '/');
    const expected = licenseIdFor(relative);
    const declared = declaredLicenseId(content);
    // A header with the wrong licence is never rewritten automatically: relicensing a file is a
    // decision, so it is reported in both modes.
    if (declared && declared !== expected) mismatched.push(`${relative} (${declared}, expected ${expected})`);
    const next = withHeader(content, path.extname(file), expected);
    if (next === content) continue;
    touched.push(relative);
    if (!check) await writeFile(file, next);
  }

  if (mismatched.length) {
    console.error(`✗ ${mismatched.length} fichier(s) avec une licence SPDX inattendue pour leur dossier :`);
    for (const f of mismatched) console.error(`  ${f}`);
    process.exit(1);
  }

  if (check) {
    if (touched.length) {
      console.error(`✗ ${touched.length} fichier(s) sans en-tête SPDX :`);
      for (const f of touched) console.error(`  ${f}`);
      console.error('  → lancer : node scripts/add-license-headers.mjs');
      process.exit(1);
    }
    console.log(`✓ en-têtes SPDX présents (${files.length} fichiers)`);
    return;
  }
  console.log(
    touched.length
      ? `✓ en-tête ajouté à ${touched.length} fichier(s) sur ${files.length}`
      : `✓ rien à faire, les ${files.length} fichiers portent déjà l'en-tête`,
  );
}

// Run directly (and not imported by a test) → launch it.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
