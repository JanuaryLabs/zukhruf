import type { DatabaseSync } from 'node:sqlite';

/**
 * The database that the work of a transaction gets (ADR 0004): its statements
 * run on `connection`, inside the open transaction. It has no transaction and
 * no provision, and no store takes it: a store's statements would commit or
 * roll back with a transaction that is not its own.
 */
export class SqliteDatabaseTransaction {
  /** The engine, by which a store picks its driver. */
  readonly engine = 'sqlite';
  /** The connection of the database, inside the open transaction. */
  readonly connection: DatabaseSync;

  constructor(connection: DatabaseSync) {
    this.connection = connection;
  }
}
