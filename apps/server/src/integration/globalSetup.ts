// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  adminDatabaseUrl,
  databaseNameOf,
  loadItestDatabaseUrl,
  SNAPSHOT_DATABASES,
  snapshotDatabaseUrl,
} from './itestEnv.js';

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

/**
 * The folder tree must still agree with the V2 pipeline once every test file has written to the
 * database (phase 2b step 4: the mirror triggers keep it in step). The statement raises, and the
 * suite fails, when `pipeline_tree_drift()` lists anything; the message names the first rows.
 */
const DRIFT_CHECK = `DO $$
DECLARE
  found text;
BEGIN
  SELECT string_agg(entity || ' ' || entity_id || ': ' || problem, '; ') INTO found
    FROM (SELECT * FROM pipeline_tree_drift() LIMIT 20) d;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'folder tree drift after the integration suite: %', found;
  END IF;
END
$$;`;

async function checkTreeDrift(url: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'review-itest-'));
  const file = join(dir, 'drift.sql');
  try {
    await writeFile(file, DRIFT_CHECK, 'utf8');
    await prisma(['db', 'execute', '--file', file], { DATABASE_URL: url });
    say('  folder tree: no drift');
  } catch (error) {
    // Vitest reports a teardown error but still exits 0: the exit code is set here.
    say(`\x1b[1;31m  ${error instanceof Error ? error.message : String(error)}\x1b[0m`);
    process.exitCode = 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Builds a snapshot database (`itestEnv.ts`): every migration before `before`, applied by
 * `migrate deploy` from a copy of the migrations folder, named by a throwaway Prisma config. The
 * config reads its URL from `DATABASE_URL`, so no URL is written to disk.
 */
async function migrateBefore(url: string, before: string): Promise<void> {
  const source = join(process.cwd(), 'prisma/migrations');
  const dir = await mkdtemp(join(tmpdir(), 'review-itest-'));
  try {
    const target = join(dir, 'migrations');
    for (const entry of await readdir(source)) {
      if (entry !== 'migration_lock.toml' && entry.localeCompare(before) >= 0) continue;
      await cp(join(source, entry), join(target, entry), { recursive: true });
    }
    const config = join(dir, 'prisma.config.mjs');
    const paths = { schema: join(process.cwd(), 'prisma/schema.prisma'), migrations: { path: target } };
    const body = `export default { ...${JSON.stringify(paths)}, datasource: { url: process.env.DATABASE_URL } };\n`;
    await writeFile(config, body, 'utf8');
    await prisma(['migrate', 'deploy', '--config', config], { DATABASE_URL: url });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  const url = loadItestDatabaseUrl();
  const name = databaseNameOf(url);
  say(`\x1b[1;36m▶ Intégration — base jetable « ${name} »\x1b[0m`);

  await recreateDatabase(url, name);
  // Since Prisma 7, reset neither generates the client nor seeds: no flags needed for that.
  await prisma(['migrate', 'reset', '--force'], {
    DATABASE_URL: url,
  });
  say('  migrations appliquées, base vide');
  // In parallel: each snapshot is its own database.
  await Promise.all(
    SNAPSHOT_DATABASES.map(async ({ name: snapshot, before }) => {
      const snapshotUrl = snapshotDatabaseUrl(url, snapshot);
      await recreateDatabase(snapshotUrl, databaseNameOf(snapshotUrl));
      await migrateBefore(snapshotUrl, before);
      say(`  base « ${databaseNameOf(snapshotUrl)} » migrée jusqu'avant ${before}`);
    }),
  );
  say('');
  return () => checkTreeDrift(url);
}
