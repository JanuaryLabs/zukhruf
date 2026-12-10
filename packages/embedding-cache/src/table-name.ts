import { quoteIdentifier } from '@zukhruf/sql/sqlserver';

const part = '[A-Za-z_][A-Za-z0-9_]*';
const sqliteName = new RegExp(`^${part}$`);
const sqlServerName = new RegExp(`^${part}\\.${part}$`);

/**
 * The name of a SQLite table, quoted. The declaration reads its table from
 * the main database, so the name has no schema. The name goes into the SQL
 * text, so only letters, digits and underscores pass.
 */
export function sqliteTableName(table: string): string {
  if (!sqliteName.test(table))
    throw new TypeError(
      `The table name ${JSON.stringify(table)} is not an identifier: use letters, digits and underscores, with no schema.`,
    );
  return `"${table}"`;
}

/**
 * The schema and the name of a SQL Server table. A declared table names its
 * schema, and the ledger of schema-drift goes in that schema. The name goes
 * into the SQL text, so only letters, digits and underscores pass.
 */
export function sqlServerTableName(table: string): {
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
