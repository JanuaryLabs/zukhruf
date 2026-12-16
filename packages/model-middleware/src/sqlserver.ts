import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';
import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';
import { quoteIdentifier } from '@zukhruf/sql/sqlserver';

import type { ModelCacheStore } from './store.ts';

const sqlServerName = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The schema and the name of a SQL Server table. A declared table names its
 * schema, and the ledger of schema-drift goes in that schema. The name goes
 * into the SQL text, so only letters, digits and underscores pass.
 */
function sqlServerTableName(table: string): {
  readonly schema: string;
  readonly quoted: string;
} {
  if (!sqlServerName.test(table))
    throw new TypeError(
      `The table name ${JSON.stringify(table)} is not a schema and a name: use letters, digits and underscores, with the schema before a dot.`,
    );
  const dot = table.indexOf('.');
  const schema = table.slice(0, dot);
  return {
    schema,
    quoted: `${quoteIdentifier(schema)}.${quoteIdentifier(table.slice(dot + 1))}`,
  };
}

/**
 * Keeps each value in a SQL Server table, `[key] VARCHAR(64) PRIMARY KEY,
 * value VARBINARY(MAX)`. The host applies the declaration of the table
 * before the store opens (docs/adr/0006). Each parameter and each column it
 * reads is a hex string, so no driver has to map a binary type. The store
 * and the check of its table send only `query` of the port of `@zukhruf/sql`,
 * with the signal of the call; the host applies the declaration through a
 * queryable that has `transaction` too.
 */
export class SqlServerModelCacheStore implements ModelCacheStore {
  /**
   * The table of a store, with the ledger of schema-drift in the schema of
   * the table. The host applies it before the first store opens.
   */
  static declaration(table: string): SqlServerDeclaration {
    const { schema, quoted } = sqlServerTableName(table);
    return new SqlServerDeclaration(
      [
        `CREATE TABLE ${quoted} ([key] VARCHAR(64) NOT NULL PRIMARY KEY, value VARBINARY(MAX) NOT NULL)`,
      ],
      {
        name: `@zukhruf/model-middleware/sqlserver:${table}`,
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
  }): Promise<SqlServerModelCacheStore> {
    await SqlServerModelCacheStore.declaration(table).check(
      queryable,
      signal === undefined ? {} : { signal },
    );
    return new SqlServerModelCacheStore(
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
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, Uint8Array>> {
    const rows = await this.#queryable.query(
      `SELECT [key], CONVERT(VARCHAR(MAX), value, 2) AS value FROM ${this.#table}
       WHERE [key] IN (SELECT [key] FROM OPENJSON(@keys) WITH ([key] VARCHAR(MAX) '$'))`,
      { keys: JSON.stringify(keys) },
      options,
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
    options?: { readonly signal?: AbortSignal },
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
      options,
    );
  }
}
