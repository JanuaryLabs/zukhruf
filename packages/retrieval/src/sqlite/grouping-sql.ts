import type { SQLInputValue } from 'node:sqlite';

import {
  type FieldOf,
  type Fragment,
  type GroupingSql,
  type ScoreColumn,
  type ScoreScale,
  fragment,
  partsOf,
} from '../grouping.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import { identifier } from '../sql/identifier.ts';

const storedFields = new Set(['source', 'seq', 'start', 'end']);

/** The column of the passages that holds a passage field or `metadata.<key>`. */
const columnOf = (field: string): string =>
  identifier(storedFields.has(field) ? field : field.slice('metadata.'.length));

/**
 * The grouping SQL of SQLite, over the passages `passages` (one SQLite
 * identifier), for one statement. A field of a row is read from the passages
 * by its id. An array is a JSON array, which `json_each` takes apart (ADR
 * 0028).
 */
export function sqliteGroupingSql<M extends Metadata>(
  passages: string,
): GroupingSql<StoredPassage<M>> {
  let aliases = 0;
  const sql = (
    text: TemplateStringsArray,
    ...holes: readonly Fragment[]
  ): Fragment =>
    fragment(
      text.flatMap((part, index) => {
        const hole = holes[index];
        return hole === undefined ? [part] : [part, ...partsOf(hole)];
      }),
    );
  const bind = (value: string | number | null): Fragment =>
    fragment([{ value }]);
  const alias = (): Fragment => fragment([`"grouping_${++aliases}"`]);
  const column = (row: Fragment, name: string): Fragment =>
    sql`${row}.${fragment([identifier(name)])}`;
  const field = (row: Fragment, name: string): Fragment =>
    sql`(SELECT p.${fragment([columnOf(name)])} FROM ${fragment([passages])} p WHERE p."id" = ${column(row, 'id')})`;
  return {
    sql,
    bind,
    alias,
    query: (row) => column(row, 'query'),
    id: (row) => column(row, 'id'),
    score: <S extends ScoreScale>(row: Fragment): ScoreColumn<S> =>
      column(row, 'score'),
    collapseOf: (row) => column(row, 'collapse'),
    field: (row, name: FieldOf<StoredPassage<M>>) => field(row, name),
    values: (row, name: FieldOf<StoredPassage<M>>) => {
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
    collapse: ({ field: name, values, over }) =>
      over === undefined
        ? sql`json_object('field', ${bind(name)}, 'values', json(${values}))`
        : sql`json_object('field', ${bind(name)}, 'values', json(${values}), 'over', json(${over}))`,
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
    } else {
      text += part.native;
      // The package wrote these values for SQLite.
      parameters.push(...(part.parameters as readonly SQLInputValue[]));
    }
  }
  return { text, parameters };
}
