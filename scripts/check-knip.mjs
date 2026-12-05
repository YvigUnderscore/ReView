// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dead code and unused dependencies (knip), with a ratchet.
 *
 * Knip reads every workspace (knip.jsonc) and reports unused files, exports, types and dependencies,
 * dependencies used but not declared, and duplicate exports. Each finding is counted per rule and per
 * file (`knip/<issue type>`), then compared with `scripts/audit-baseline.json`, the shared list of
 * legacy debt (`{ rule, file, count }`):
 *   - a count above its baseline, or a finding in a file with no baseline entry, fails: new dead code
 *     is removed, or, when knip cannot see the use (a name loaded at run time), declared in
 *     knip.jsonc with a comment;
 *   - a count below its baseline also fails, until the baseline is lowered with `--update`: the
 *     ceiling follows the debt down and never comes back up.
 * `--update` only lowers or removes `knip/*` entries; it refuses to raise one or add one. Entries of
 * other rules in the baseline are left as they are.
 *
 * Usage: node scripts/check-knip.mjs [--update]
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = path.join(ROOT, 'scripts', 'audit-baseline.json');
const RULE_PREFIX = 'knip/';

/**
 * apps/server/vitest.integration.config.ts derives its database from this variable and refuses to
 * load without it. Knip loads that config to find the integration tests; nothing connects.
 */
const PLACEHOLDER_ITEST_DATABASE_URL = 'postgresql://knip@localhost:5432/knip_itest';

/** Counts knip's JSON report per rule and file, sorted, in the baseline's shape. */
export function countFindings(report) {
  const counts = new Map();
  for (const issue of report.issues) {
    for (const [type, value] of Object.entries(issue)) {
      if (type === 'file' || value === null || typeof value !== 'object') continue;
      const n = Array.isArray(value) ? value.length : Object.keys(value).length;
      if (n === 0) continue;
      const key = `${RULE_PREFIX}${type}\u0000${issue.file}`;
      counts.set(key, (counts.get(key) ?? 0) + n);
    }
  }
  return [...counts]
    .map(([key, count]) => {
      const [rule, file] = key.split('\u0000');
      return { rule, file, count };
    })
    .sort((a, b) => a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file));
}

/** Compares current findings with the baseline's knip entries: what went up, what went down. */
export function compareWithBaseline(baseline, current) {
  const key = (e) => `${e.rule}\u0000${e.file}`;
  const allowed = new Map(
    baseline.filter((e) => e.rule.startsWith(RULE_PREFIX)).map((e) => [key(e), e.count]),
  );
  const seen = new Map(current.map((e) => [key(e), e.count]));
  const increased = current
    .filter((e) => e.count > (allowed.get(key(e)) ?? 0))
    .map((e) => ({ ...e, allowed: allowed.get(key(e)) ?? 0 }));
  const decreased = [...allowed]
    .filter(([k, count]) => (seen.get(k) ?? 0) < count)
    .map(([k, allowedCount]) => {
      const [rule, file] = k.split('\u0000');
      return { rule, file, count: seen.get(k) ?? 0, allowed: allowedCount };
    });
  return { increased, decreased };
}

/** The baseline with its knip entries lowered to the current counts (zero entries dropped). */
export function lowerBaseline(baseline, current) {
  const { increased } = compareWithBaseline(baseline, current);
  if (increased.length) throw new Error('refusing to raise the baseline');
  const key = (e) => `${e.rule}\u0000${e.file}`;
  const seen = new Map(current.map((e) => [key(e), e.count]));
  return baseline
    .map((e) => (e.rule.startsWith(RULE_PREFIX) ? { ...e, count: seen.get(key(e)) ?? 0 } : e))
    .filter((e) => e.count > 0);
}

/** Knip prints its JSON report on one line; config files loaded on the way may log before it. */
export function parseReport(stdout) {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('{"issues"'));
  if (!line) throw new Error('no JSON report in knip output');
  return JSON.parse(line);
}

function runKnip() {
  const bin = path.join(ROOT, 'node_modules', 'knip', 'bin', 'knip.js');
  const result = spawnSync(process.execPath, [bin, '--reporter', 'json', '--no-progress', '--no-exit-code'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      ITEST_DATABASE_URL: process.env.ITEST_DATABASE_URL ?? PLACEHOLDER_ITEST_DATABASE_URL,
    },
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    throw new Error(`knip exited with status ${result.status}`);
  }
  return parseReport(result.stdout);
}

function main() {
  const current = countFindings(runKnip());
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));

  if (process.argv.includes('--update')) {
    writeFileSync(BASELINE, `${JSON.stringify(lowerBaseline(baseline, current), null, 2)}\n`);
    console.log('\x1b[0;32m✓ knip baseline lowered to the current counts\x1b[0m');
    return;
  }

  const { increased, decreased } = compareWithBaseline(baseline, current);
  for (const e of increased) {
    console.error(`\x1b[0;31m✗ ${e.rule} in ${e.file}: ${e.count} (baseline ${e.allowed})\x1b[0m`);
  }
  for (const e of decreased) {
    console.error(`\x1b[0;33m↓ ${e.rule} in ${e.file}: ${e.count} (baseline ${e.allowed})\x1b[0m`);
  }
  if (increased.length) {
    console.error('  New dead code or dependency issue: run `pnpm exec knip` to see it, then remove it.');
    console.error('  A use knip cannot see (a name loaded at run time) goes in knip.jsonc, with a comment.');
  }
  if (decreased.length) {
    console.error('  Debt went down: lower the baseline with `node scripts/check-knip.mjs --update`.');
  }
  if (increased.length || decreased.length) process.exit(1);
  const total = current.reduce((n, e) => n + e.count, 0);
  console.log(`\x1b[0;32m✓ knip: ${total} finding(s), all within the baseline\x1b[0m`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
