import type { Features } from '../hugging-face/dataset-card.ts';

/**
 * One row of `queries.jsonl` and a query, as a `QrelsFormat` is one qrels
 * file and its `Qrels` (ranking ADR 0019): ir_datasets' `queries_cls()` with
 * `JsonlQueries(mapping)`. A query is plain data, so it survives
 * `structuredClone` and `postMessage`.
 */
export interface QueryFormat<Q> {
  /**
   * The type of each field that `stringify` writes beside the row's `_id`,
   * which a Hugging Face layout declares in the queries config's
   * `dataset_info`, as `load_dataset` casts each row to it.
   */
  readonly features: Features;
  /**
   * The query of one row, from its fields with its id field left out. A
   * throw refuses the row, and the layout names the row's line in its error.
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
  readonly features: Features = new Map([['text', { dtype: 'string' }]]);

  parse(fields: Readonly<Record<string, unknown>>): string {
    const { text } = fields;
    if (typeof text !== 'string')
      throw new TypeError(`text is a string, not ${JSON.stringify(text)}`);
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
 * none, which its `WhenText` overload allows only for a `Layout<string>`.
 * The layout's overloads prove that `Q` is `string` when `queries` is
 * undefined, a proof that TypeScript cannot follow into the generic body of a
 * constructor, so this one generic signature over a `string` body is the
 * bridge, and only a `WhenText` constructor may call it without `queries`.
 */
export function orText<Q>(queries: QueryFormat<Q> | undefined): QueryFormat<Q>;
export function orText(
  queries: QueryFormat<string> | undefined,
): QueryFormat<string> {
  return queries ?? new TextQuery();
}
