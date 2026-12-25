import type { Database } from '@zukhruf/database';
import { quote } from '@zukhruf/errors';

import { type CacheTable, storeOptions } from './store/cache-table.ts';
import { PostgresCacheTable } from './store/postgres-cache-table.ts';
import { SqliteCacheTable } from './store/sqlite-cache-table.ts';
import { SqlServerCacheTable } from './store/sqlserver-cache-table.ts';

const identifier = /^[a-z_]\w*$/i;

/**
 * Where a cache middleware keeps each key and its value: a table of the
 * database that the host built (root ADR 0016). A key is 64 hex characters.
 * The first value written for a key stays: a later set of that key changes
 * nothing. The first operation of the store waits for the database to
 * provision its table, with its rows kept.
 */
export class ModelCacheStore {
  readonly #database: Database;
  readonly #table: CacheTable;

  /**
   * Runs no query. `table` is one identifier, with no schema: on Postgres and
   * SQL Server the table is in the schema of the database. It goes into the
   * SQL text, so only letters, digits and underscores pass.
   */
  constructor(database: Database, options: { readonly table: string }) {
    if (!identifier.test(options.table))
      throw new TypeError(
        `The table name ${quote(options.table)} is not an identifier: use letters, digits and underscores, with no schema.`,
      );
    this.#database = database;
    switch (database.engine) {
      case 'sqlite':
        this.#table = new SqliteCacheTable(database, options.table);
        break;
      case 'postgres':
        this.#table = new PostgresCacheTable(database, options.table);
        break;
      case 'sqlserver':
        this.#table = new SqlServerCacheTable(database, options.table);
        break;
    }
  }

  /** The value of each key that the store holds. A key it does not hold is absent. */
  async get(
    keys: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, Uint8Array>> {
    await this.#provision(options?.signal);
    return this.#table.get(keys, options?.signal);
  }

  /** Keeps each value under its key, unless the store holds the key. */
  async set(
    entries: ReadonlyMap<string, Uint8Array>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void> {
    await this.#provision(options?.signal);
    await this.#table.set(entries, options?.signal);
  }

  async #provision(signal: AbortSignal | undefined): Promise<void> {
    await this.#database.provision(this.#table.declaration, {
      rows: 'keep',
      ...storeOptions(signal),
    });
  }
}
