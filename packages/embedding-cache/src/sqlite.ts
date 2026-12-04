import type { DatabaseSync } from 'node:sqlite';

import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';

import { fromHex, toHex } from './float64.ts';
import type { EmbeddingCacheStore } from './index.ts';
import { sqliteTableName } from './table-name.ts';

/**
 * Keeps each vector in a SQLite table, `key TEXT PRIMARY KEY, vector BLOB`,
 * as the bytes of its float64 values. The host applies the declaration of
 * the table before the store opens (ADR 0006).
 */
export class SqliteEmbeddingCacheStore implements EmbeddingCacheStore {
  /** The table of a store. The host applies it before the first store opens. */
  static declaration(table: string): SqliteDeclaration {
    return new SqliteDeclaration(
      [
        `CREATE TABLE ${sqliteTableName(table)} (key TEXT PRIMARY KEY, vector BLOB NOT NULL)`,
      ],
      { name: `@zukhruf/embedding-cache/sqlite:${table.toLowerCase()}` },
    );
  }

  readonly #database: DatabaseSync;
  readonly #table: string;

  /** Throws SchemaDriftError when the table is missing or stale, and runs no DDL. */
  constructor({ database, table }: { database: DatabaseSync; table: string }) {
    SqliteEmbeddingCacheStore.declaration(table).check(database);
    this.#database = database;
    this.#table = sqliteTableName(table);
  }

  async get(
    keys: readonly string[],
  ): Promise<ReadonlyMap<string, readonly number[]>> {
    const rows = this.#database
      .prepare(
        `SELECT key, hex(vector) AS vector FROM ${this.#table} WHERE key IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(keys));
    return new Map(
      rows.map((row) => [String(row['key']), fromHex(String(row['vector']))]),
    );
  }

  async set(entries: ReadonlyMap<string, readonly number[]>): Promise<void> {
    this.#database
      .prepare(
        `INSERT INTO ${this.#table} (key, vector)
         SELECT value ->> 0, unhex(value ->> 1) FROM json_each(?) WHERE true
         ON CONFLICT (key) DO NOTHING`,
      )
      .run(
        JSON.stringify(
          [...entries].map(([key, vector]) => [key, toHex(vector)]),
        ),
      );
  }
}
