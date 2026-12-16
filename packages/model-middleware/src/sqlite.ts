import type { DatabaseSync } from 'node:sqlite';

import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';

import type { ModelCacheStore } from './store.ts';

const sqliteName = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The name of a SQLite table, quoted. The declaration reads its table from
 * the main database, so the name has no schema. The name goes into the SQL
 * text, so only letters, digits and underscores pass.
 */
function sqliteTableName(table: string): string {
  if (!sqliteName.test(table))
    throw new TypeError(
      `The table name ${JSON.stringify(table)} is not an identifier: use letters, digits and underscores, with no schema.`,
    );
  return `"${table}"`;
}

/**
 * Keeps each value in a SQLite table, `key TEXT PRIMARY KEY, value BLOB`.
 * The host applies the declaration of the table before the store opens
 * (docs/adr/0006).
 */
export class SqliteModelCacheStore implements ModelCacheStore {
  /** The table of a store. The host applies it before the first store opens. */
  static declaration(table: string): SqliteDeclaration {
    return new SqliteDeclaration(
      [
        `CREATE TABLE ${sqliteTableName(table)} (key TEXT PRIMARY KEY, value BLOB NOT NULL)`,
      ],
      { name: `@zukhruf/model-middleware/sqlite:${table.toLowerCase()}` },
    );
  }

  readonly #database: DatabaseSync;
  readonly #table: string;

  /** Throws SchemaDriftError when the table is missing or stale, and runs no DDL. */
  constructor({
    database,
    table,
  }: {
    readonly database: DatabaseSync;
    readonly table: string;
  }) {
    SqliteModelCacheStore.declaration(table).check(database);
    this.#database = database;
    this.#table = sqliteTableName(table);
  }

  // node:sqlite is synchronous, so a statement checks the signal before it runs.
  async get(
    keys: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, Uint8Array>> {
    options?.signal?.throwIfAborted();
    const rows = this.#database
      .prepare(
        `SELECT key, hex(value) AS value FROM ${this.#table} WHERE key IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(keys));
    return new Map(
      rows.map((row) => [
        String(row['key']),
        Uint8Array.fromHex(String(row['value'])),
      ]),
    );
  }

  async set(
    entries: ReadonlyMap<string, Uint8Array>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void> {
    options?.signal?.throwIfAborted();
    this.#database
      .prepare(
        `INSERT INTO ${this.#table} (key, value)
         SELECT value ->> 0, unhex(value ->> 1) FROM json_each(?) WHERE true
         ON CONFLICT (key) DO NOTHING`,
      )
      .run(
        JSON.stringify(
          [...entries].map(([key, value]) => [key, value.toHex()]),
        ),
      );
  }
}
