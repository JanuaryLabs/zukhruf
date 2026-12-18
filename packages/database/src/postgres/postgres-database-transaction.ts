import type { PostgresQueryable } from '@zukhruf/sql/postgres';

/**
 * The database that the work of a transaction gets (ADR 0004): its statements
 * run on `queryable`, the transaction. It has no transaction, no provision and
 * no reserve, and no store takes it: a store's statements would run in a
 * transaction that is not its own, and commit or roll back with it.
 */
export class PostgresDatabaseTransaction {
  /** The engine, by which a store picks its driver. */
  readonly engine = 'postgres';
  /** The schema of every store's tables, as in the database of the transaction. */
  readonly schema: string;
  /** The transaction; a nested unit joins it with `queryable.transaction`. */
  readonly queryable: PostgresQueryable;

  constructor(
    transaction: PostgresQueryable,
    options: { readonly schema: string },
  ) {
    this.schema = options.schema;
    this.queryable = transaction;
  }
}
