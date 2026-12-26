import { RefusedDataError } from '../refused-data-error.ts';

/**
 * One row of a file, a JSON object or a parquet row, whose fields a reader
 * checks; each refusal names the row by `where`.
 */
export class Row {
  /** The row in words, such as `Line 2 of corpus.jsonl`. */
  readonly where: string;
  /** The fields of the row. A null of parquet is a field that the row lacks, so its reader leaves it out. */
  readonly fields: Readonly<Record<string, unknown>>;

  constructor(where: string, fields: Readonly<Record<string, unknown>>) {
    this.where = where;
    this.fields = fields;
  }

  /** The row's own field `name`, or undefined. */
  field(name: string): unknown {
    const own: unknown = Object.getOwnPropertyDescriptor(
      this.fields,
      name,
    )?.value;
    return own;
  }

  /**
   * The id in the first of the fields `names` that the row has. A number or a
   * bigint is its string; any other value is a RefusedDataError.
   */
  id(names: readonly string[]): string {
    // BEIR's Hugging Face loader (beir/datasets/data_loader_hf.py:119, :142)
    // and mteb's beir.ts:35 cast a number id; BEIR's generic loader keeps the
    // number, which no qrels line matches. A bigint is a parquet INT64, which
    // datasets casts the same way.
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

  /** The refusal of the field `name`, which holds `value` in place of what is `expected`. */
  fieldError(name: string, expected: string, value: unknown): RefusedDataError {
    return new RefusedDataError(
      `${this.where}: ${name} is ${expected}, not ${JSON.stringify(value, bigints)}`,
    );
  }
}

// JSON.stringify throws on a bigint, which a parquet INT64 gives.
function bigints(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
