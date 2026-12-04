// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { adminDatabaseUrl, databaseNameOf, loadItestDatabaseUrl } from './itestEnv.js';

const run = promisify(execFile);

/**
 * Prepares the integration suite: a fresh database on every run.
 *
 * Two steps, in this order:
 *  1. drop and create the database: `migrate reset` only empties the schemas `schema.prisma`
 *     models (`public`), so a schema only migrations create (`core`) would survive a previous
 *     run and fail its migration;
 *  2. `prisma migrate reset --force`: the schema is rebuilt **by the versioned migrations**,
 *     never by a `db push`. A broken migration therefore fails the suite here, instead of being
 *     discovered in production.
 *
 * Intended consequence: no test can depend on what a previous run left behind, and the
 * development database is no longer touched at all.
 */

/** Setup log. `console` is banned in `src/`, and pino is not loaded here. */
function say(message: string): void {
  process.stdout.write(`${message}\n`);
}

/**
 * The Prisma CLI is launched through its JavaScript file, not through `npx`.
 *
 * On Windows `npx` is a `.cmd` file, which Node refuses to launch without `shell: true` since the
 * CVE-2024-27980 fix; and `shell: true` concatenates arguments without escaping them, while one of
 * them is a connection URL. Naming the script avoids both problems and also skips resolving `npx`.
 */
const prismaCli = join(
  dirname(createRequire(join(process.cwd(), 'package.json')).resolve('prisma/package.json')),
  'build/index.js',
);

const prisma = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  run(process.execPath, [prismaCli, ...args], {
    env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1', ...env },
    maxBuffer: 8 * 1024 * 1024,
  });

/**
 * Drops and creates the database (its name ends in `_itest`: `loadItestDatabaseUrl` checked it).
 * One statement per call: `DROP DATABASE` and `CREATE DATABASE` cannot run in a transaction block.
 */
async function recreateDatabase(url: string, name: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'review-itest-'));
  const file = join(dir, 'database.sql');
  const execute = async (statement: string) => {
    await writeFile(file, statement, 'utf8');
    // The CLI takes its target from prisma.config.ts, which reads DATABASE_URL.
    await prisma(['db', 'execute', '--file', file], { DATABASE_URL: adminDatabaseUrl(url) });
  };
  try {
    await execute(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`);
    await execute(`CREATE DATABASE "${name}";`);
    say(`  database "${name}" recreated`);
  } catch {
    // Not allowed to drop or create it: a real connection failure will be reported by `migrate reset`.
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export default async function setup(): Promise<void> {
  const url = loadItestDatabaseUrl();
  const name = databaseNameOf(url);
  say(`\x1b[1;36m▶ Intégration — base jetable « ${name} »\x1b[0m`);

  await recreateDatabase(url, name);
  // Since Prisma 7, reset neither generates the client nor seeds: no flags needed for that.
  await prisma(['migrate', 'reset', '--force'], {
    DATABASE_URL: url,
  });
  say('  migrations appliquées, base vide\n');
}
