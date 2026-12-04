// SPDX-FileCopyrightText: 2026 Yvig Bidon
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from 'kysely';

/**
 * The raw-SQL half of a Prisma transaction client (`Prisma.TransactionClient`), the only part used
 * here. Prisma runs it on the transaction's own connection, through its `pg` driver adapter.
 */
export interface RawSqlExecutor {
  $queryRawUnsafe: (query: string, ...values: unknown[]) => PromiseLike<unknown>;
  $executeRawUnsafe: (query: string, ...values: unknown[]) => PromiseLike<number>;
}

/** Statements that change rows and report how many, unless they return them. */
const ROW_WRITES = new Set(['InsertQueryNode', 'UpdateQueryNode', 'DeleteQueryNode', 'MergeQueryNode']);

/**
 * A Kysely bound to one open transaction: every query it builds runs on that transaction's connection,
 * so Prisma and Kysely writes of one operation commit or roll back together. Prisma has no type for
 * some PostgreSQL features (`ltree`, advisory locks, `SET LOCAL ROLE`); Kysely writes those.
 *
 * The transaction belongs to whoever opened it (the operation registry): this Kysely can neither begin
 * nor commit one. Values come back as Prisma's raw queries type them (`bigint` for `int8`, `Date`
 * for timestamps, `Decimal` for `numeric`).
 */
export function kyselyOnTransaction<DB>(executor: RawSqlExecutor): Kysely<DB> {
  return new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new TransactionDriver(executor),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

/** Raised when code tries to manage the transaction a Kysely was bound to. */
export class TransactionOwnershipError extends Error {
  override readonly name = 'TransactionOwnershipError';

  constructor() {
    super('This Kysely runs inside a transaction it does not own: it cannot begin, commit or roll back');
  }
}

class TransactionDriver implements Driver {
  readonly #connection: DatabaseConnection;

  constructor(executor: RawSqlExecutor) {
    this.#connection = new TransactionConnection(executor);
  }

  async init(): Promise<void> {
    // Nothing to open: the connection is the transaction's.
  }

  acquireConnection(): Promise<DatabaseConnection> {
    return Promise.resolve(this.#connection);
  }

  beginTransaction(): Promise<void> {
    return Promise.reject(new TransactionOwnershipError());
  }

  commitTransaction(): Promise<void> {
    return Promise.reject(new TransactionOwnershipError());
  }

  rollbackTransaction(): Promise<void> {
    return Promise.reject(new TransactionOwnershipError());
  }

  async releaseConnection(): Promise<void> {
    // Released with the transaction, by its owner.
  }

  async destroy(): Promise<void> {
    // Same: the pool is Prisma's.
  }
}

class TransactionConnection implements DatabaseConnection {
  constructor(private readonly executor: RawSqlExecutor) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const { sql, parameters, query } = compiledQuery;
    const writesRows = ROW_WRITES.has(query.kind);
    // Kysely types `returning` on every write node; at run time it is absent or undefined without one.
    const returning: unknown = 'returning' in query ? query.returning : undefined;
    const returnsRows = !writesRows || returning !== undefined;
    if (!returnsRows) {
      const count = await this.executor.$executeRawUnsafe(sql, ...parameters);
      return { rows: [], numAffectedRows: BigInt(count) };
    }
    const rows = (await this.executor.$queryRawUnsafe(sql, ...parameters)) as R[];
    return writesRows ? { rows, numAffectedRows: BigInt(rows.length) } : { rows };
  }

  async *streamQuery<R>(compiledQuery: CompiledQuery): AsyncIterableIterator<QueryResult<R>> {
    // Prisma's raw queries do not stream: the whole result comes as one chunk.
    yield await this.executeQuery<R>(compiledQuery);
  }
}
