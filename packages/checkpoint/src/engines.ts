import type { PostgresDatabase } from '@zukhruf/database/postgres';
import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import type { SqlServerDatabase } from '@zukhruf/database/sqlserver';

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
 * The output of a commit, which runs in the commit's transaction after the
 * check of the epoch (ADR 0020), and gets the database bound to that
 * transaction. node:sqlite is synchronous, so a SQLite write returns
 * undefined and runs to its end before the commit goes on; a Postgres or SQL
 * Server write is async.
 */
export type Write<E extends Engine> = (
  transaction: Engines[E],
) => E extends 'sqlite' ? undefined : Promise<void>;
