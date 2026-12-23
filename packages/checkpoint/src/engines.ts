import type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import type {
  SqliteDatabase,
  SqliteDatabaseTransaction,
} from '@zukhruf/database/sqlite';
import type {
  SqlServerDatabase,
  SqlServerDatabaseTransaction,
} from '@zukhruf/database/sqlserver';

/**
 * The database of each engine, by the name in its `engine` (ADR 0018). A
 * store is typed by the name, so that its write and its driver follow from
 * one type parameter (TypeScript #47109).
 */
export type Engines = {
  readonly sqlite: SqliteDatabase;
  readonly postgres: PostgresDatabase;
  readonly sqlserver: SqlServerDatabase;
};

/** The name of an engine, as the `engine` of its database gives it. */
export type Engine = keyof Engines;

/**
 * The database that the work of a transaction gets on each engine (database
 * ADR 0004): the fence, the write and the save of a commit, and the removal
 * and the write of a reset, run on it, and no store takes it.
 */
export type Transactions = {
  readonly sqlite: SqliteDatabaseTransaction;
  readonly postgres: PostgresDatabaseTransaction;
  readonly sqlserver: SqlServerDatabaseTransaction;
};

/**
 * The output of a commit, which runs in the commit's transaction after the
 * check of the epoch (ADR 0020), or of a reset, which runs in the reset's
 * transaction after it raises the epochs (ADR 0023). It gets the database of
 * that transaction. node:sqlite is synchronous, so a SQLite write returns
 * undefined and runs to its end before the commit or the reset goes on; a
 * Postgres or SQL Server write is async.
 */
export type Write<E extends Engine> = (
  transaction: Transactions[E],
) => E extends 'sqlite' ? undefined : Promise<void>;
