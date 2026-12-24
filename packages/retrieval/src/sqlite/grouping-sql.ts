import type { SQLInputValue } from 'node:sqlite';

import { quoteIdentifier } from '@zukhruf/sql/sqlite';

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

const storedFields = new Set(['source', 'seq', 'start', 'end']);

/** The column of the passages that holds a passage field or `metadata.<key>`. */
const columnOf = (field: string): string =>
  quoteIdentifier(
    storedFields.has(field) ? field : field.slice('metadata.'.length),
  );

/**
 * The grouping SQL of SQLite, over the passages `passages` (one SQLite
 * identifier), for one statement. A field of a row is read from the passages
 * by its id. An array is a JSON array, which `json_each` takes apart (ADR
 * 0028).
 */
export function sqliteGroupingSql<S extends ScoreScale>(
  passages: string,
  scale: S,
): GroupingSqlOf<FieldOf<StoredPassage>, S> {
  const { sql, bind, alias } = statementFragments();
  const column = (row: Fragment, name: string): Fragment =>
    sql`${row}.${fragment([quoteIdentifier(name)])}`;
  const field = (row: Fragment, name: string): Fragment =>
    sql`(SELECT p.${fragment([columnOf(name)])} FROM ${fragment([passages])} p WHERE p."id" = ${column(row, 'id')})`;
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
      if (storedFields.has(name)) {
        return { join: sql``, value: field(row, name) };
      }
      // The value is read once, through a one-element array; an array of
      // values gives each element, and anything else, an empty array too,
      // gives one row (a null for an empty array).
      const [cell, element] = [alias(), alias()];
      const value = sql`${cell}."value"`;
      const array = sql`json_valid(${value}) AND json_type(${value}) = 'array'`;
      return {
        join: sql`CROSS JOIN json_each(json_array(${field(row, name)})) ${cell} CROSS JOIN json_each(CASE WHEN ${array} AND json_array_length(${value}) > 0 THEN ${value} ELSE json_array(CASE WHEN ${array} THEN NULL ELSE ${value} END) END) ${element}`,
        value: sql`${element}."value"`,
      };
    },
    collect: (value, order) =>
      sql`json_group_array(${value} ORDER BY ${order})`,
    collapse: ({ field: name, nullPolicy, values, over }) =>
      over === undefined
        ? sql`json_object('field', ${bind(name)}, 'nullPolicy', ${bind(nullPolicy)}, 'values', json(${values}))`
        : sql`json_object('field', ${bind(name)}, 'nullPolicy', ${bind(nullPolicy)}, 'values', json(${values}), 'over', json(${over}))`,
    innerHits: ({ total, hits }) =>
      hits === undefined
        ? sql`json_object('total', ${total})`
        : sql`json_object('total', ${total}, 'hits', json(coalesce(${hits}, '[]')))`,
  };
}

/** SQL that the package wrote for SQLite, with its `?` placeholders and their values, as a fragment. */
export const native = (
  text: string,
  parameters: readonly SQLInputValue[] = [],
): Fragment => fragment([{ native: text, parameters }]);

/** A fragment as SQLite text, with a `?` for each value, and the values in order. */
export function render(value: Fragment): {
  readonly text: string;
  readonly parameters: SQLInputValue[];
} {
  const parameters: SQLInputValue[] = [];
  let text = '';
  for (const part of partsOf(value)) {
    if (typeof part === 'string') {
      text += part;
    } else if ('value' in part) {
      text += '?';
      parameters.push(part.value);
    } else if ('native' in part) {
      text += part.native;
      parameters.push(...part.parameters);
    } else {
      throw new TypeError(
        'A SQLite statement holds SQL that the package wrote for another engine',
      );
    }
  }
  return { text, parameters };
}
