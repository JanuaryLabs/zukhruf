import { RefusedValueError } from '../refused-data-error.ts';

/**
 * One row of a file, a JSON object or a parquet row, whose fields a reader
 * checks; each refusal starts with `where` and a colon.
 */
export class Row {
  /** The place of the row, such as `corpus.jsonl: line 2`, or `line 2` for text with no file. */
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
   * bigint is its string; the empty string and any other value are each a
   * RefusedValueError.
   */
  id(names: readonly string[]): string {
    // BEIR's Hugging Face loader (beir/datasets/data_loader_hf.py:119, :142)
    // and mteb's beir.ts:35 cast a number id; BEIR's generic loader keeps the
    // number, which no qrels line matches. A bigint is a parquet INT64, which
    // datasets casts the same way. The empty string names nothing, and no line
    // of a TREC file can hold it (ranking ADR 0029).
    const name = names.find((each) => this.field(each) !== undefined);
    const value = name === undefined ? undefined : this.field(name);
    if (name !== undefined && value === '')
      throw this.fieldError(name, 'a non-empty string or a number', value);
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'bigint'
    )
      throw this.fieldError(names.join(' or '), 'a string or a number', value);
    return String(value);
  }

  /** The refusal of the field `name`, which holds `value` in place of what is `expected`, such as `a string`. */
  fieldError(
    name: string,
    expected: string,
    value: unknown,
  ): RefusedValueError {
    return new RefusedValueError({
      where: this.where,
      what: name,
      expected,
      given: value,
    });
  }
}
