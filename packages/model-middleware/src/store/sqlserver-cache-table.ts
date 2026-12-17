import type { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';

import { type CacheTable, storeOptions } from './cache-table.ts';

/**
 * One SQL Server identifier, as QUOTENAME makes it. A copy of quoteIdentifier
 * of `@zukhruf/sql/sqlserver`, whose module loads `mssql`: a host that builds a
 * SqliteDatabase must not load it (docs/copied-code.md).
 */
function bracketed(name: string): string {
  if (name.length > 128)
    throw new RangeError(
      `A SQL Server identifier has at most 128 characters; this name has ${name.length}.`,
    );
  return `[${name.replaceAll(']', ']]')}]`;
}

/**
 * The cache in a SQL Server table, `[key] VARCHAR(64) PRIMARY KEY, value
 * VARBINARY(MAX)`, in the schema of the database. Each parameter and each
 * column it reads is a hex string, so no driver has to map a binary type.
 */
export class SqlServerCacheTable implements CacheTable {
  readonly declaration: CacheTable['declaration'];
  readonly #queryable: SqlServerQueryable;
  readonly #table: string;

  /** `table` is one identifier, which ModelCacheStore checked. */
  constructor(database: SqlServerDatabase, table: string) {
    const schema = bracketed(database.schema);
    this.#queryable = database.queryable;
    this.#table = `${schema}.${bracketed(table)}`;
    // The name and the table statement are those of SqlServerModelCacheStore,
    // so the ledger rows that it wrote still match.
    this.declaration = {
      name: `@zukhruf/model-middleware/sqlserver:${database.schema}.${table}`,
      statements: [
        `CREATE SCHEMA ${schema}`,
        `CREATE TABLE ${this.#table} ([key] VARCHAR(64) NOT NULL PRIMARY KEY, value VARBINARY(MAX) NOT NULL)`,
      ],
    };
  }

  async get(
    keys: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<ReadonlyMap<string, Uint8Array>> {
    const rows = await this.#queryable.query(
      `SELECT [key], CONVERT(VARCHAR(MAX), value, 2) AS value FROM ${this.#table}
       WHERE [key] IN (SELECT [key] FROM OPENJSON(@keys) WITH ([key] VARCHAR(MAX) '$'))`,
      { keys: JSON.stringify(keys) },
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
      `MERGE ${this.#table} WITH (HOLDLOCK) AS target
       USING (
         SELECT [key], CONVERT(VARBINARY(MAX), value, 2) AS value
         FROM OPENJSON(@entries) WITH ([key] VARCHAR(MAX) '$[0]', value VARCHAR(MAX) '$[1]')
       ) AS source
       ON target.[key] = source.[key]
       WHEN NOT MATCHED THEN INSERT ([key], value) VALUES (source.[key], source.value);`,
      {
        entries: JSON.stringify(
          [...entries].map(([key, value]) => [key, value.toHex()]),
        ),
      },
      storeOptions(signal),
    );
  }
}
