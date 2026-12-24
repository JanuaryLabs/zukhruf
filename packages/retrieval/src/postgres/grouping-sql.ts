import { type PostgresParameter, quoteIdentifier } from '@zukhruf/sql/postgres';

import {
  type FieldOf,
  type Fragment,
  type GroupingSqlOf,
  type ScoreScale,
  fragment,
  materialized,
  partsOf,
  statementFragments,
} from '../grouping.ts';
import type { StoredPassage } from '../passage.ts';
import { bind as bindTo } from './bind.ts';

const storedFields = new Set(['source', 'seq', 'start', 'end']);

/** The column of the passages that holds a passage field or `metadata.<key>`. */
const columnOf = (field: string): string =>
  quoteIdentifier(
    storedFields.has(field) ? field : field.slice('metadata.'.length),
  );

/**
 * The grouping SQL of Postgres, over the passages `passages` (one qualified
 * Postgres relation), for one statement. A field of a row is read from the
 * passages by its id, which the hits carry in the type of the passages, so
 * the read goes through their primary key; a tie of scores inside a group
 * goes to the smaller id in the collation of that column, the byte order of
 * `COLLATE "C"` in the contract that elt writes. A metadata field is read
 * as `to_jsonb` reads it, the value that the passage gives the host: a
 * Postgres array or a `jsonb` array gives each element, an empty array one
 * null, and any other value itself (ADR 0028).
 */
export function postgresGroupingSql<S extends ScoreScale>(
  passages: string,
  scale: S,
): GroupingSqlOf<FieldOf<StoredPassage>, S> {
  const { sql, bind, alias } = statementFragments();
  const column = (row: Fragment, name: string): Fragment =>
    sql`${row}.${fragment([quoteIdentifier(name)])}`;
  const relation = fragment([passages]);
  const field = (row: Fragment, name: string): Fragment =>
    sql`(SELECT p.${fragment([columnOf(name)])} FROM ${relation} p WHERE p."id" = ${column(row, 'id')})`;
  return {
    scale,
    sql,
    bind,
    alias,
    with: materialized,
    query: (row) => column(row, 'query'),
    id: (row) => column(row, 'id'),
    score: (row) => column(row, 'score'),
    collapseOf: (row) => column(row, 'collapse'),
    head: (row) => column(row, 'head'),
    field: (row, name: FieldOf<StoredPassage>) => field(row, name),
    values: (row, name: FieldOf<StoredPassage>) => {
      const passage = alias();
      const stored = sql`${passage}.${fragment([columnOf(name)])}`;
      const read = sql`JOIN ${relation} ${passage} ON ${passage}."id" = ${column(row, 'id')}`;
      if (storedFields.has(name)) return { join: read, value: stored };
      // The value is read once, as jsonb; an array of values gives each
      // element, and anything else, an empty array too, gives one row (a
      // null for an empty array). A JSON null is a null.
      const [cell, element] = [alias(), alias()];
      const value = sql`${cell}."value"`;
      const array = sql`jsonb_typeof(${value}) = 'array'`;
      return {
        join: sql`${read} CROSS JOIN LATERAL (SELECT to_jsonb(${stored}) AS "value") ${cell} CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN ${array} AND jsonb_array_length(${value}) > 0 THEN ${value} ELSE jsonb_build_array(CASE WHEN ${array} THEN NULL ELSE ${value} END) END) ${element}("value")`,
        value: sql`NULLIF(${element}."value", 'null'::jsonb)`,
      };
    },
    collect: (value, order) => sql`jsonb_agg(${value} ORDER BY ${order})`,
    // The cell is text, as SQLite's, so a level above takes `max` of it.
    collapse: ({ field: name, nullPolicy, values, over }) =>
      over === undefined
        ? sql`jsonb_build_object('field', ${bind(name)}, 'nullPolicy', ${bind(nullPolicy)}, 'values', ${values})::text`
        : sql`jsonb_build_object('field', ${bind(name)}, 'nullPolicy', ${bind(nullPolicy)}, 'values', ${values}, 'over', (${over})::jsonb)::text`,
    innerHits: ({ total, hits }) =>
      hits === undefined
        ? sql`jsonb_build_object('total', ${total})::text`
        : sql`jsonb_build_object('total', ${total}, 'hits', coalesce(${hits}, '[]'::jsonb))::text`,
  };
}

/** SQL that the package wrote for Postgres, whose `$n` placeholders already number the values of the statement. */
export const native = (text: string): Fragment => fragment([text]);

/**
 * A fragment as Postgres text: each value is added to `parameters`, after
 * those that the native SQL of the statement numbers, as a `$n` typed by its
 * value (`text`, `int8` or `float8`), since Postgres cannot infer the type of
 * a parameter in a select list; a null is `NULL`.
 */
export function render(
  value: Fragment,
  parameters: PostgresParameter[],
): string {
  let text = '';
  for (const part of partsOf(value)) {
    if (typeof part === 'string') {
      text += part;
    } else if ('value' in part) {
      text += placeholder(parameters, part.value);
    } else {
      throw new TypeError(
        'A Postgres statement holds SQL that the package wrote for another engine',
      );
    }
  }
  return text;
}

function placeholder(
  parameters: PostgresParameter[],
  value: string | number | null,
): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return `${bindTo(parameters, value)}::text`;
  return Number.isInteger(value)
    ? `${bindTo(parameters, value)}::int8`
    : `${bindTo(parameters, value)}::float8`;
}
