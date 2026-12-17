import type { Rows } from '@zukhruf/schema-drift';
import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';
import type {
  SqlServerIsolationLevel,
  SqlServerQueryable,
} from '@zukhruf/sql/sqlserver';

import { Provisions } from '../provisions.ts';

/**
 * A SQL Server database: the queryable that the host built, the schema of its
 * stores' tables and of the schema-drift ledger, the provisions of every store
 * in it, and its transactions. A store runs its statements on `queryable`, and
 * calls `provision` before its first one.
 */
export class SqlServerDatabase {
  /** The engine, by which a store picks its driver. */
  readonly engine = 'sqlserver';
  /** The schema of every store's tables, and of the ledger of schema-drift. */
  readonly schema: string;
  /** The queryable that the host built, or the transaction of this database. */
  readonly queryable: SqlServerQueryable;
  #root: Root;

  constructor(
    queryable: SqlServerQueryable,
    options: { readonly schema: string; readonly migrate?: boolean },
  ) {
    this.schema = options.schema;
    this.queryable = queryable;
    this.#root = new Root(queryable, options.migrate ?? true);
  }

  /**
   * Runs work in a transaction of the queryable (sql ADR 0006): commits when
   * work resolves and gives back its value, rolls back when it rejects (sql
   * ADR 0017). Work gets a database bound to the transaction, which shares the
   * provisions of this one.
   */
  async transaction<T>(
    work: (transaction: SqlServerDatabase) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T> {
    return await this.queryable.transaction(
      (transaction) => work(this.#bound(transaction)),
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
    const root = this.#root;
    await root.provisions.wait(
      declaration,
      async () => {
        const made = new SqlServerDeclaration(declaration.statements, {
          name: declaration.name,
          ledgerSchema: this.schema,
        });
        await (root.migrate
          ? made.apply(root.queryable, { rows: options.rows })
          : made.check(root.queryable));
      },
      options.signal,
    );
  }

  #bound(transaction: SqlServerQueryable): SqlServerDatabase {
    const bound = new SqlServerDatabase(transaction, { schema: this.schema });
    bound.#root = this.#root;
    return bound;
  }
}

/** The queryable that the host built, and what its databases share. */
class Root {
  readonly queryable: SqlServerQueryable;
  readonly migrate: boolean;
  readonly provisions = new Provisions();

  constructor(queryable: SqlServerQueryable, migrate: boolean) {
    this.queryable = queryable;
    this.migrate = migrate;
  }
}
