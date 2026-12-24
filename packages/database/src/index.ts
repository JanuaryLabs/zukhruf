import type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from './postgres.ts';
import type { SqliteDatabase, SqliteDatabaseTransaction } from './sqlite.ts';
import type {
  SqlServerDatabase,
  SqlServerDatabaseTransaction,
} from './sqlserver.ts';

export type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
  SqliteDatabase,
  SqliteDatabaseTransaction,
  SqlServerDatabase,
  SqlServerDatabaseTransaction,
};

/** The database that a store takes; the store picks its driver by `engine`. */
export type Database = SqliteDatabase | PostgresDatabase | SqlServerDatabase;

/** The database that the work of a transaction gets; no store takes it. */
export type DatabaseTransaction =
  | SqliteDatabaseTransaction
  | PostgresDatabaseTransaction
  | SqlServerDatabaseTransaction;
