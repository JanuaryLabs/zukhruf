import type { SchemaElement } from 'hyparquet';

import { RefusedDataError } from '../refused-data-error.ts';
import { valueText } from './row.ts';

/**
 * One row of a queries file, JSON Lines or parquet, and a query, as a
 * `QrelsFormat` is one qrels file and its `Qrels` (ranking ADR 0019):
 * ir_datasets' `queries_cls()` with `JsonlQueries(mapping)`. A query is plain
 * data, so it survives `structuredClone` and `postMessage`.
 */
export interface QueryFormat<Q> {
  /**
   * The parquet schema of each field that `stringify` writes beside `_id`:
   * one list per field, the field's element first, then its children in
   * order, as hyparquet-writer's `schema` reads them.
   */
  readonly fields: ReadonlyArray<readonly [SchemaElement, ...SchemaElement[]]>;
  /**
   * The query of one row, from its fields with its id field left out. A
   * throw refuses the row: the layout throws a `RefusedDataError` that names
   * the row's line, with what `parse` threw as its cause.
   */
  parse(fields: Readonly<Record<string, unknown>>): Q;
  /**
   * The fields that a layout writes beside the row's `_id`, and that `parse`
   * reads back to an equal query. They hold no `_id` of their own.
   */
  stringify(query: Q): Readonly<Record<string, unknown>>;
}

/**
 * BEIR's and MTEB's row: the query is its `text`, a string, and every other
 * field is ignored (ranking ADR 0008, rule 2).
 */
export class TextQuery implements QueryFormat<string> {
  readonly fields: ReadonlyArray<readonly [SchemaElement, ...SchemaElement[]]> =
    [
      [
        {
          name: 'text',
          type: 'BYTE_ARRAY',
          converted_type: 'UTF8',
          repetition_type: 'REQUIRED',
        },
      ],
    ];

  parse(fields: Readonly<Record<string, unknown>>): string {
    const { text } = fields;
    if (typeof text !== 'string')
      throw new RefusedDataError(`text is a string, not ${valueText(text)}`);
    return text;
  }

  stringify(text: string): Readonly<Record<string, unknown>> {
    return { text };
  }
}

/**
 * `T` when `Q` is `string` exactly, else `never`: the options of a layout's
 * constructor that takes no `QueryFormat` and reads each query as its `text`.
 * `string | Foo` is left out too, since `TextQuery.stringify` writes a string
 * only.
 */
export type WhenText<Q, T> = [Q] extends [string]
  ? [string] extends [Q]
    ? T
    : never
  : never;

/**
 * The format of a layout: `queries`, or `TextQuery` when the constructor took
 * none, which `WhenText` in its signature allows only for a `Layout<string>`.
 * The signature proves that `Q` is `string` when `queries` is undefined, a
 * proof that TypeScript cannot follow into the generic body of a constructor,
 * so this one generic signature over a `string` body is the bridge, and only a
 * `WhenText` constructor may call it without `queries`.
 */
export function orText<Q>(queries: QueryFormat<Q> | undefined): QueryFormat<Q>;
export function orText(
  queries: QueryFormat<string> | undefined,
): QueryFormat<string> {
  return queries ?? new TextQuery();
}
