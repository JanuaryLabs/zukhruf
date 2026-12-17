import type { PostgresDatabase } from '@zukhruf/database/postgres';
import type { PostgresQueryable } from '@zukhruf/sql/postgres';
import { quoteIdentifier } from '@zukhruf/sql/postgres';

import { type CacheTable, storeOptions } from './cache-table.ts';

/**
 * The cache in a Postgres table, `key text PRIMARY KEY, value bytea`, in the
 * schema of the database. Each value crosses the wire as hex text, so no
 * driver has to map a binary type.
 */
export class PostgresCacheTable implements CacheTable {
  readonly declaration: CacheTable['declaration'];
  readonly #queryable: PostgresQueryable;
  readonly #table: string;

  /** `table` is one identifier, which ModelCacheStore checked. */
  constructor(database: PostgresDatabase, table: string) {
    const schema = quoteIdentifier(database.schema);
    this.#queryable = database.queryable;
    this.#table = `${schema}.${quoteIdentifier(table)}`;
    this.declaration = {
      name: `@zukhruf/model-middleware/postgres:${database.schema}.${table}`,
      statements: [
        `CREATE SCHEMA ${schema}`,
        `CREATE TABLE ${this.#table} (key text PRIMARY KEY, value bytea NOT NULL)`,
      ],
    };
  }

  async get(
    keys: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<ReadonlyMap<string, Uint8Array>> {
    const rows = await this.#queryable.query(
      `SELECT key, encode(value, 'hex') AS value FROM ${this.#table} WHERE key = ANY ($1::text[])`,
      [keys],
      storeOptions(signal),
    );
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
    await this.#queryable.query(
      `INSERT INTO ${this.#table} (key, value)
       SELECT entry.key, decode(entry.value, 'hex')
       FROM unnest($1::text[], $2::text[]) AS entry (key, value)
       ON CONFLICT (key) DO NOTHING`,
      [
        [...entries.keys()],
        [...entries.values()].map((value) => value.toHex()),
      ],
      storeOptions(signal),
    );
  }
}
