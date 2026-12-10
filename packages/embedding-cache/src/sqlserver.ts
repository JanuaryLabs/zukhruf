import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';
import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';

import { fromHex, toHex } from './float64.ts';
import type { EmbeddingCacheStore } from './index.ts';
import { sqlServerTableName } from './table-name.ts';

/**
 * Keeps each vector in a SQL Server table, `[key] VARCHAR(64) PRIMARY KEY,
 * vector VARBINARY(MAX)`, as the bytes of its float64 values. Not the
 * `VECTOR` type, which keeps float32 or float16 and would round. The host
 * applies the declaration of the table before the store opens (ADR 0006).
 * Each parameter and each column it reads is a string, so no driver has to
 * map a binary type. The store and the check of its table send only `query`
 * of the port of `@zukhruf/sql`; the host applies the declaration through a
 * queryable that has `transaction` too.
 */
export class SqlServerEmbeddingCacheStore implements EmbeddingCacheStore {
  /**
   * The table of a store, with the ledger of schema-drift in the schema of
   * the table. The host applies it before the first store opens.
   */
  static declaration(table: string): SqlServerDeclaration {
    const { schema, quoted } = sqlServerTableName(table);
    return new SqlServerDeclaration(
      [
        `CREATE TABLE ${quoted} ([key] VARCHAR(64) NOT NULL PRIMARY KEY, vector VARBINARY(MAX) NOT NULL)`,
      ],
      {
        name: `@zukhruf/embedding-cache/sqlserver:${table}`,
        ledgerSchema: schema,
      },
    );
  }

  /**
   * Checks the table and gives the store. Throws SchemaDriftError when the
   * table is missing or stale, and runs no DDL.
   */
  static async open({
    queryable,
    table,
    signal,
  }: {
    readonly queryable: Pick<SqlServerQueryable, 'query'>;
    readonly table: string;
    readonly signal?: AbortSignal;
  }): Promise<SqlServerEmbeddingCacheStore> {
    await SqlServerEmbeddingCacheStore.declaration(table).check(
      queryable,
      signal === undefined ? {} : { signal },
    );
    return new SqlServerEmbeddingCacheStore(
      queryable,
      sqlServerTableName(table).quoted,
    );
  }

  readonly #queryable: Pick<SqlServerQueryable, 'query'>;
  readonly #table: string;

  private constructor(
    queryable: Pick<SqlServerQueryable, 'query'>,
    table: string,
  ) {
    this.#queryable = queryable;
    this.#table = table;
  }

  async get(
    keys: readonly string[],
  ): Promise<ReadonlyMap<string, readonly number[]>> {
    const rows = await this.#queryable.query(
      `SELECT [key], CONVERT(VARCHAR(MAX), vector, 2) AS vector FROM ${this.#table}
       WHERE [key] IN (SELECT [key] FROM OPENJSON(@keys) WITH ([key] VARCHAR(MAX) '$'))`,
      { keys: JSON.stringify(keys) },
    );
    return new Map(
      rows.map((row) => [String(row['key']), fromHex(String(row['vector']))]),
    );
  }

  async set(entries: ReadonlyMap<string, readonly number[]>): Promise<void> {
    await this.#queryable.query(
      `MERGE ${this.#table} WITH (HOLDLOCK) AS target
       USING (
         SELECT [key], CONVERT(VARBINARY(MAX), vector, 2) AS vector
         FROM OPENJSON(@entries) WITH ([key] VARCHAR(MAX) '$[0]', vector VARCHAR(MAX) '$[1]')
       ) AS source
       ON target.[key] = source.[key]
       WHEN NOT MATCHED THEN INSERT ([key], vector) VALUES (source.[key], source.vector);`,
      {
        entries: JSON.stringify(
          [...entries].map(([key, vector]) => [key, toHex(vector)]),
        ),
      },
    );
  }
}
