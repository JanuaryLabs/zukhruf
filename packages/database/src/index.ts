import type { PostgresDatabase } from './postgres.ts';
import type { SqliteDatabase } from './sqlite.ts';
import type { SqlServerDatabase } from './sqlserver.ts';

/** The database that a store takes; the store picks its driver by `engine`. */
export type Database = SqliteDatabase | PostgresDatabase | SqlServerDatabase;
