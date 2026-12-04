// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * Pool bounds, set here when the URL does not set them.
 *
 * Unbounded, the pool follows the hardware, PER PROCESS. Two processes connect (API and worker) and PostgreSQL is left at its
 * image default, `max_connections = 100`: on a 32-physical-core host — an ordinary machine for a transcoding server — the old
 * engine asked for 2 × 65 = 130 connections for 100 available. The second process to start gets "FATAL: sorry, too many
 * clients already", and `restart: always` relaunches it in a loop. The bound must therefore not follow the hardware.
 *
 * Ten connections comfortably cover the product's load (short queries), and leave room for backups, migrations and a second replica.
 */
const DEFAULT_CONNECTION_LIMIT = 10;

/** Maximum wait (seconds) for a free connection before returning a clear error. */
const DEFAULT_POOL_TIMEOUT_S = 20;

/**
 * Server-side execution guard, in milliseconds.
 *
 * Without it, an aggregation that went wrong (production views, Gantt) holds its connection indefinitely: the only way out is a
 * manual `pg_terminate_backend`.
 *
 * ⚠ Set on the APPLICATION's CONNECTION, not on the role per migration: an `ALTER ROLE … SET statement_timeout` would also apply
 * to the Prisma CLI sessions, hence to `prisma migrate deploy` — an index built on a large table would then make the migration fail
 * after one minute, at container start-up. The CLI does not instantiate this module: it keeps the raw `DATABASE_URL`, without a delay.
 */
const DEFAULT_STATEMENT_TIMEOUT_MS = 60_000;

/** Strictly positive integer read from the environment, otherwise the fallback. */
function positiveInt(raw: string | null | undefined, fallback: number): number {
  const value = Number(raw);
  return raw && Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Connection URL parameters that only the old Prisma query engine understood. The `pg` driver does not:
 * they are read here, translated into pool settings, and removed from the URL handed to the driver.
 */
const ENGINE_PARAMS: readonly string[] = ['connection_limit', 'pool_timeout', 'schema'];

/** Pool settings for the `pg` driver adapter, and the PostgreSQL schema queries target. */
export interface PoolSettings {
  connectionString: string;
  /** Pool size: `connection_limit` in the URL, otherwise `DB_POOL`, otherwise 10. */
  max: number;
  /** Wait for a free connection: `pool_timeout` (seconds) in the URL, otherwise `DB_POOL_TIMEOUT`, otherwise 20 s. */
  connectionTimeoutMillis: number;
  /** Absent when the URL already sets `options`: the operator's choice wins over ours. */
  statement_timeout?: number;
  /** `schema` from the URL, when it is not the default `public`. */
  schema?: string;
}

/**
 * Pool settings derived from a connection URL and the environment.
 *
 * Same contract as with the old engine: `docker-compose.yml` writes `connection_limit` and `pool_timeout` in the two
 * `DATABASE_URL`s it builds, so that the bound is readable where an operator looks for it. Whatever the URL sets wins; only
 * what is missing comes from `DB_POOL`, `DB_POOL_TIMEOUT` and `DB_STATEMENT_TIMEOUT_MS`. This covers all the OTHER execution
 * paths too — a hand-written `.env`, a stack that is not the repository's, a script launched from the host.
 *
 * Returns `undefined` for anything that is not a PostgreSQL URL: the client then fails at its first query with the driver's
 * own error.
 */
export function poolSettings(
  rawUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): PoolSettings | undefined {
  if (!rawUrl || !/^(?:postgres|postgresql):\/\//i.test(rawUrl)) return undefined;
  // The query starts at the first "?" AFTER the last "@": a badly encoded password containing one must not make half the
  // credentials pass as parameters.
  const queryAt = rawUrl.indexOf('?', rawUrl.lastIndexOf('@') + 1);
  const base = queryAt < 0 ? rawUrl : rawUrl.slice(0, queryAt);
  const query = queryAt < 0 ? '' : rawUrl.slice(queryAt + 1);
  const params = new URLSearchParams(query);

  // Kept as written, not rebuilt with `params.toString()`: URLSearchParams writes a space as "+", and the server splits
  // `options` on spaces, so a "+" would become an unknown token and the connection would fail.
  const kept = query
    .split('&')
    .filter((pair) => pair !== '' && !ENGINE_PARAMS.includes(pair.split('=', 1)[0] ?? ''));
  const schema = params.get('schema');

  return {
    connectionString: kept.length > 0 ? `${base}?${kept.join('&')}` : base,
    max: positiveInt(params.get('connection_limit') ?? env.DB_POOL, DEFAULT_CONNECTION_LIMIT),
    connectionTimeoutMillis:
      positiveInt(params.get('pool_timeout') ?? env.DB_POOL_TIMEOUT, DEFAULT_POOL_TIMEOUT_S) * 1000,
    ...(params.has('options')
      ? {}
      : { statement_timeout: positiveInt(env.DB_STATEMENT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS) }),
    ...(schema && schema !== 'public' ? { schema } : {}),
  };
}

/**
 * PrismaClient singleton — reused across hot-reloads in dev to avoid
 * exhausting the connection pool.
 */
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createClient(): PrismaClient {
  const { schema, ...pool } = poolSettings(process.env.DATABASE_URL) ?? {
    connectionString: process.env.DATABASE_URL ?? '',
  };
  return new PrismaClient({
    // The adapter owns this pool: `prisma.$disconnect()` (graceful shutdown) ends it.
    adapter: new PrismaPg(pool, schema ? { schema } : undefined),
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
