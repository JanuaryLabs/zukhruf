import {
  type SqlServerParameter,
  quoteIdentifier,
} from '@zukhruf/sql/sqlserver';

import {
  type FieldOf,
  type Fragment,
  type GroupingSqlOf,
  type ScoreScale,
  fragment,
  partsOf,
  statementFragments,
} from '../grouping.ts';
import type { StoredPassage } from '../passage.ts';
import { binary } from './binary.ts';
import { bind as bindTo } from './bind.ts';

const storedFields = new Set(['source', 'seq', 'start', 'end']);

/** The column of the passages that holds a passage field or `metadata.<key>`. */
const columnOf = (field: string): string =>
  quoteIdentifier(
    storedFields.has(field) ? field : field.slice('metadata.'.length),
  );

/**
 * The grouping SQL of SQL Server, over the passages `passages` (one qualified
 * SQL Server relation), for one statement. A field of a row is read from the
 * passages by its id, which the hits carry in the collation of the id column,
 * binary in the contract that elt writes, so the read is a seek. A metadata
 * field is read as the passage gives it to the host, the JSON of `FOR JSON`:
 * a `json` array (elt's array column) gives each element, an empty array one
 * null, and any other value itself; text that holds JSON is text (ADR 0028).
 * A value keeps its JSON type in a `sql_variant`, so a number and its text
 * are two groups, and text compares in binary; text of more than 4,000
 * characters groups by its first 4,000, and an object or array inside an
 * array by its JSON text. The statement reads its identifiers in double
 * quotes as well, as with `QUOTED_IDENTIFIER ON`, the setting of mssql.
 */
export function sqlServerGroupingSql<S extends ScoreScale>(
  passages: string,
  scale: S,
): GroupingSqlOf<FieldOf<StoredPassage>, S> {
  const { sql, bind, alias } = statementFragments();
  const column = (row: Fragment, name: string): Fragment =>
    sql`${row}.${fragment([quoteIdentifier(name)])}`;
  const relation = fragment([passages]);
  const field = (row: Fragment, name: string): Fragment =>
    sql`(SELECT p.${fragment([columnOf(name)])} FROM ${relation} p WHERE p.[id] = ${column(row, 'id')})`;
  return {
    scale,
    sql,
    bind,
    alias,
    with: (relations, body) =>
      relations.length === 0 ? body : fragment([{ with: relations, body }]),
    query: (row) => column(row, 'query'),
    id: (row) => column(row, 'id'),
    score: (row) => column(row, 'score'),
    collapseOf: (row) => column(row, 'collapse'),
    head: (row) => column(row, 'head'),
    field: (row, name: FieldOf<StoredPassage>) => field(row, name),
    values: (row, name: FieldOf<StoredPassage>) => {
      const passage = alias();
      const stored = sql`${passage}.${fragment([columnOf(name)])}`;
      const read = sql`JOIN ${relation} ${passage} ON ${passage}.[id] = ${column(row, 'id')}`;
      if (name === 'source')
        return { join: read, value: sql`${stored} ${fragment([binary])}` };
      if (storedFields.has(name)) return { join: read, value: stored };
      // The value is read once, as the JSON of its row; an array of values
      // gives each element, and anything else, an empty array too, gives one
      // row (a null for an empty array).
      const [cell, element] = [alias(), alias()];
      const [value, type] = [sql`${element}.[value]`, sql`${element}.[type]`];
      const array = sql`IIF(${cell}.[type] = 4, ${cell}.[value], NULL)`;
      return {
        join: sql`${read} CROSS APPLY OPENJSON((SELECT ${stored} AS [value] FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES)) ${cell} CROSS APPLY (
          SELECT e.[value], e.[type] FROM OPENJSON(${array}) e
          UNION ALL
          SELECT IIF(${cell}.[type] = 4, NULL, ${cell}.[value]), IIF(${cell}.[type] = 4, 0, ${cell}.[type])
          WHERE JSON_PATH_EXISTS(ISNULL(${array}, N'[]'), '$[0]') = 0
        ) ${element}`,
        value: sql`CASE ${type} WHEN 0 THEN NULL WHEN 2 THEN CAST(CAST(${value} AS FLOAT) AS SQL_VARIANT) WHEN 3 THEN CAST(IIF(${value} = N'true', CAST(1 AS BIT), CAST(0 AS BIT)) AS SQL_VARIANT) ELSE CAST(CAST(${value} AS NVARCHAR(4000)) ${fragment([binary])} AS SQL_VARIANT) END`,
      };
    },
    collect: (value, order) =>
      sql`JSON_ARRAYAGG(${value} ORDER BY ${order} NULL ON NULL)`,
    // The cell is text, so a level above takes `max` of it.
    collapse: ({ field: name, nullPolicy, values, over }) =>
      over === undefined
        ? sql`JSON_OBJECT('field': ${bind(name)}, 'nullPolicy': ${bind(nullPolicy)}, 'values': JSON_QUERY(${values}))`
        : sql`JSON_OBJECT('field': ${bind(name)}, 'nullPolicy': ${bind(nullPolicy)}, 'values': JSON_QUERY(${values}), 'over': JSON_QUERY(${over}))`,
    innerHits: ({ total, hits }) =>
      hits === undefined
        ? sql`JSON_OBJECT('total': ${total})`
        : sql`JSON_OBJECT('total': ${total}, 'hits': JSON_QUERY(ISNULL(${hits}, N'[]')))`,
  };
}

/** SQL that the package wrote for SQL Server, whose `@pN` placeholders name values of the statement's parameters already. */
export const native = (text: string): Fragment => fragment([text]);

/**
 * A fragment as one SQL Server statement: each value is added to
 * `parameters`, after those that the native SQL of the statement names, as
 * an `@pN`; a null is `NULL`. The relations of each `with` go to the head of
 * the statement, as one `WITH`, each after the relations that it reads.
 */
export function render(
  value: Fragment,
  parameters: Record<string, SqlServerParameter>,
): string {
  const relations: string[] = [];
  const text = renderInto(value, parameters, relations);
  return relations.length === 0
    ? text
    : `WITH ${relations.join(',\n')}\n${text}`;
}

function renderInto(
  value: Fragment,
  parameters: Record<string, SqlServerParameter>,
  relations: string[],
): string {
  let text = '';
  for (const part of partsOf(value)) {
    if (typeof part === 'string') {
      text += part;
    } else if ('value' in part) {
      text += part.value === null ? 'NULL' : bindTo(parameters, part.value);
    } else if ('with' in part) {
      for (const [name, relation] of part.with) {
        const body = renderInto(relation, parameters, relations);
        relations.push(
          `${renderInto(name, parameters, relations)} AS (${body})`,
        );
      }
      text += renderInto(part.body, parameters, relations);
    } else {
      throw new TypeError(
        'A SQL Server statement holds SQL that the package wrote for another engine',
      );
    }
  }
  return text;
}
