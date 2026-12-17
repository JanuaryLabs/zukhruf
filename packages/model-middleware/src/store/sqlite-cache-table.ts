import type { DatabaseSync } from 'node:sqlite';

import type { SqliteDatabase } from '@zukhruf/database/sqlite';

import type { CacheTable } from './cache-table.ts';

/**
 * The cache in a SQLite table, `key TEXT PRIMARY KEY, value BLOB`, of the main
 * database. node:sqlite is synchronous, so a statement checks the signal
 * before it runs.
 */
export class SqliteCacheTable implements CacheTable {
  readonly declaration: CacheTable['declaration'];
  readonly #connection: DatabaseSync;
  readonly #table: string;

  /** `table` is one identifier, which ModelCacheStore checked. */
  constructor(database: SqliteDatabase, table: string) {
    this.#connection = database.connection;
    this.#table = `"${table}"`;
    // SQLite matches a table name in any case, so the name of the declaration
    // is in lower case, and one table has one declaration.
    this.declaration = {
      name: `@zukhruf/model-middleware/sqlite:${table.toLowerCase()}`,
      statements: [
        `CREATE TABLE ${this.#table} (key TEXT PRIMARY KEY, value BLOB NOT NULL)`,
      ],
    };
  }

  async get(
    keys: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<ReadonlyMap<string, Uint8Array>> {
    signal?.throwIfAborted();
    const rows = this.#connection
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
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    this.#connection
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
