import type { SQLOutputValue } from 'node:sqlite';

import type { KeyValue } from '@zukhruf/snapshot-differential';
import { quoteIdentifier } from '@zukhruf/sql/sqlite';
import type { Snapshot } from '@zukhruf/sqlite-snapshot';

import type { Key, Row } from './change-event.ts';

// A row with its key, as the differential compares it.
export type KeyedRow = { readonly key: Key; readonly after: Row };

// A table of the feed, and the columns of the identity that SQLite makes
// unique and not NULL.
export type Table = {
  readonly name: string;
  readonly keyColumns: readonly string[];
  /** The columns of a row's after, in their order. */
  readonly columns: readonly string[];
  rows(): Iterable<KeyedRow>;
};

// Each entry of PRAGMA table_list with type table, except the internal
// tables of SQLite. Views, virtual tables and shadow tables have no rows of
// their own in the file.
export function tablesOf(snapshot: Snapshot): Table[] {
  return snapshot
    .all(
      `SELECT name FROM pragma_table_list
       WHERE schema = 'main' AND type = 'table'
         AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
       ORDER BY name`,
    )
    .map(({ name }) => {
      const table = text(name);
      const primaryKey = identifyingPrimaryKey(snapshot, table);
      const from = `FROM ${quoteIdentifier(table)}`;
      // The statement names its columns also when the table has no row.
      const columns = snapshot
        .prepare(`SELECT * ${from}`)
        .columns()
        .map((column) => column.name);
      if (primaryKey === null)
        return {
          name: table,
          keyColumns: ['rowid'],
          columns,
          rows: () =>
            rowsOf(snapshot, `SELECT rowid AS rowid, * ${from}`).map(
              ({ rowid, ...after }) => ({
                key: { rowid: keyValue(rowid) },
                after,
              }),
            ),
        };
      return {
        name: table,
        keyColumns: primaryKey,
        columns,
        rows: () =>
          rowsOf(snapshot, `SELECT * ${from}`).map((row) => {
            const after = { ...row };
            return {
              key: Object.fromEntries(
                primaryKey.map((column) => [column, keyValue(after[column])]),
              ),
              after,
            };
          }),
      };
    });
}

// The columns of the declared primary key when SQLite makes it unique and
// not NULL: as an alias of the rowid, or when each of its columns is NOT
// NULL. PRAGMA table_info gives NOT NULL for each primary key column of a
// WITHOUT ROWID table, because SQLite enforces it there. null when the rowid
// identifies the row: a table with no primary key, or one whose declared
// primary key can hold NULL in many rows.
function identifyingPrimaryKey(
  snapshot: Snapshot,
  table: string,
): readonly string[] | null {
  const columns = snapshot.all(
    'SELECT name, "notnull" FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk',
    table,
  );
  if (columns.length === 0) return null;
  // SQLite makes an index for each primary key but an alias of the rowid.
  // The type alone does not tell it: INTEGER PRIMARY KEY DESC in a column
  // definition is no alias, and can hold NULL.
  const rowidAlias =
    snapshot.all(
      "SELECT 1 FROM pragma_index_list(?) WHERE origin = 'pk'",
      table,
    ).length === 0;
  if (rowidAlias || columns.every((column) => column.notnull === 1))
    return columns.map((column) => text(column.name));
  return null;
}

function text(value: SQLOutputValue | undefined): string {
  if (typeof value !== 'string')
    throw new TypeError(`SQLite gave ${String(value)} for a name`);
  return value;
}

// The rows of a table, each integer as a bigint: an INTEGER of SQLite holds
// 64 bits, and a number holds an integer exactly only up to 2^53.
function rowsOf(
  snapshot: Snapshot,
  sql: string,
): IteratorObject<Record<string, SQLOutputValue>, undefined> {
  return snapshot.prepare(sql, { readBigInts: true }).iterate();
}

// The schema rules above keep NULL out of a key.
function keyValue(value: SQLOutputValue | undefined): KeyValue {
  if (value === null || value === undefined)
    throw new TypeError(`SQLite gave ${String(value)} for a key value`);
  return value;
}
