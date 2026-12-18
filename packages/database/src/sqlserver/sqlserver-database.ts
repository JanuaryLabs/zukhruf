import type { Rows } from '@zukhruf/schema-drift';
import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';
import type {
  SqlServerConnection,
  SqlServerDataSource,
  SqlServerIsolationLevel,
  SqlServerQueryable,
} from '@zukhruf/sql/sqlserver';

import { Provisions } from '../provisions.ts';
import { SqlServerDatabaseTransaction } from './sqlserver-database-transaction.ts';

/**
 * A SQL Server database: the queryable that the host built, the schema of its
 * stores' tables and of the schema-drift ledger, the provisions of every store
 * in it, and its transactions. A store runs its statements on `queryable`, and
 * calls `provision` before its first one. Over a data source it also lends one
 * connection to one caller (ADR 0004).
 */
export class SqlServerDatabase<
  Q extends SqlServerQueryable = SqlServerQueryable,
> {
  /** The engine, by which a store picks its driver. */
  readonly engine = 'sqlserver';
  /** The schema of every store's tables, and of the ledger of schema-drift. */
  readonly schema: string;
  /** The queryable that the host built. */
  readonly queryable: Q;
  readonly #migrate: boolean;
  readonly #provisions = new Provisions();

  constructor(
    queryable: Q,
    options: { readonly schema: string; readonly migrate?: boolean },
  ) {
    this.schema = options.schema;
    this.queryable = queryable;
    this.#migrate = options.migrate ?? true;
  }

  /**
   * Runs work in a transaction of the queryable (sql ADR 0006): commits when
   * work resolves and gives back its value, rolls back when it rejects (sql
   * ADR 0017). Work gets the database of the transaction, which no store takes
   * (ADR 0004).
   */
  async transaction<T>(
    work: (transaction: SqlServerDatabaseTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T> {
    return await this.queryable.transaction(
      (transaction) =>
        work(
          new SqlServerDatabaseTransaction(transaction, {
            schema: this.schema,
          }),
        ),
      options,
    );
  }

  /**
   * Makes the declaration fit once for every store of this database: applies
   * it with rows, or only checks it when the database was built with
   * `migrate: false`. Its ledger is in `schema`. It runs on the queryable
   * that the host built, outside any transaction. A store calls it before its
   * first statement.
   */
  async provision(
    declaration: {
      readonly name: string;
      readonly statements: readonly string[];
    },
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): Promise<void> {
    await this.#provisions.wait(
      declaration,
      async () => {
        const made = new SqlServerDeclaration(declaration.statements, {
          name: declaration.name,
          ledgerSchema: this.schema,
        });
        await (this.#migrate
          ? made.apply(this.queryable, { rows: options.rows })
          : made.check(this.queryable));
      },
      options.signal,
    );
  }

  /**
   * Lends one connection of the data source to the caller alone, until it
   * releases or destroys it (sql ADR 0019). It compiles only on a database
   * over a data source: a database over one connection has none to lend.
   */
  async reserve(
    this: SqlServerDatabase<SqlServerDataSource>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SqlServerConnection> {
    return await this.queryable.reserve(options);
  }
}
