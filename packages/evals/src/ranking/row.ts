import type { FileSystem } from '@zukhruf/fs';

import { RefusedDataError } from '../refused-data-error.ts';
import type { Document } from './corpus.ts';
import type { QueryFormat } from './query-format.ts';

/**
 * The names of the field that holds the id of a row, in the order a reader
 * tries them: BEIR's `_id`, or also MTEB v2's `id`.
 */
export type IdFields = readonly ['_id'] | readonly ['_id', 'id'];

/** A row of a file and its place in the file: a byte offset or a row number. */
export type Placed = { readonly at: number; readonly row: Row };

/**
 * A file of rows, JSON Lines or parquet, which a layout reads in one pass and
 * a corpus reads one row of by its place. Each pass and each read opens the
 * file and closes it.
 */
export interface RowFile {
  /** The name of the file in its file system. */
  readonly name: string;
  /** Each row in the order of the file, with places that only grow. */
  rows(fileSystem: FileSystem): AsyncGenerator<Placed>;
  /** The row at the place that `rows` gave, or `undefined` when the file holds none there now. */
  row(fileSystem: FileSystem, at: number): Promise<Row | undefined>;
  /** The place in words, for an error. */
  place(at: number): string;
}

// One row of a file, a JSON object or a parquet row, whose fields the readers
// check; each error names the row by `where`.
export class Row {
  /** The row in words, such as `Line 2 of corpus.jsonl`. */
  readonly where: string;
  readonly #value: object;

  constructor(where: string, value: object) {
    this.where = where;
    this.#value = value;
  }

  field(name: string): unknown {
    const own: unknown = Object.getOwnPropertyDescriptor(
      this.#value,
      name,
    )?.value;
    return own;
  }

  // A number id is its string, as BEIR's Hugging Face loader
  // (beir/datasets/data_loader_hf.py:119, :142) and mteb's beir.ts:35 cast
  // it; BEIR's generic loader keeps the number, which no qrels line matches.
  // A bigint is a parquet INT64, which datasets casts the same way.
  id(names: readonly string[]): string {
    const name = names.find((each) => this.field(each) !== undefined);
    const value = name === undefined ? undefined : this.field(name);
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'bigint'
    )
      throw this.fieldError(names.join(' or '), 'a string or a number', value);
    return String(value);
  }

  newId(seen: { has(id: string): boolean }, names: IdFields): string {
    const id = this.id(names);
    if (seen.has(id))
      throw new RefusedDataError(
        `${this.where} holds the ${names.join(' or ')} "${id}" a second time`,
      );
    return id;
  }

  /**
   * The query of the row, which `format` parses from its fields with the id
   * fields `ids` left out; the error of a row that does not parse names it.
   */
  query<Q>(format: QueryFormat<Q>, ids: IdFields): Q {
    const fields = Object.fromEntries(
      Object.entries(this.#value).filter(
        ([name]) => !ids.some((id) => id === name),
      ),
    );
    try {
      return format.parse(fields);
    } catch (error) {
      throw new RefusedDataError(
        `${this.where}: ${Error.isError(error) ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  document(): Document {
    return { title: this.#title(), text: this.#text() };
  }

  /** The refusal of the field `name`, which holds `value` in place of what is `expected`. */
  fieldError(name: string, expected: string, value: unknown): RefusedDataError {
    return new RefusedDataError(
      `${this.where}: ${name} is ${expected}, not ${JSON.stringify(value, bigints)}`,
    );
  }

  #title(): string | undefined {
    const value = this.field('title');
    if (value !== undefined && typeof value !== 'string')
      throw this.fieldError('title', 'a string or missing', value);
    return value;
  }

  #text(): string {
    const value = this.field('text');
    if (typeof value !== 'string')
      throw this.fieldError('text', 'a string', value);
    return value;
  }
}

// JSON.stringify throws on a bigint, which a parquet INT64 gives.
function bigints(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
