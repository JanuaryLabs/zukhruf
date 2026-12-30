import { Judgments } from './qrels-format.ts';
import type { Qrels } from './qrels.ts';
import type { Row } from './row.ts';
import { WHOLE_GRADE } from './whole-grade.ts';

/** The names of the columns. The default is MTEB's: `query-id`, `corpus-id`, `score`. */
export type QrelsKeys = {
  readonly query: string;
  readonly document: string;
  readonly grade: string;
};

/**
 * Builds `Qrels` from the rows of their files, a row for each grade, as
 * MTEB's RetrievalDatasetLoader reads them (retrieval_dataset_loaders.py:203-211):
 * an id that is a number is its string, and a grade is a safe integer or its
 * string, as mteb/scifact writes "1", also from a parquet `DOUBLE` or `INT64`.
 * The other fields of a row are ignored. It takes one row at a time, so a
 * reader that waits for its rows and one that does not both use it (ranking
 * ADR 0028).
 */
export class QrelsBuilder {
  readonly #keys: QrelsKeys;
  readonly #grades = new Judgments();

  /** An empty key, an undefined one and a key that two roles take are each a `RangeError`, as in `JsonLinesQrels`. */
  constructor(keys?: Partial<QrelsKeys>) {
    this.#keys = qrelsKeys(keys, 'rows of qrels');
  }

  /**
   * Adds the grade of the row. An id or a grade of another type, an empty id, a
   * grade that is no safe integer are each a `RefusedValueError` that names the
   * row, and a pair graded twice is a `RepeatedEntryError` that does.
   */
  add(row: Row): void {
    const { query, document, grade } = this.#keys;
    const value = row.field(grade);
    if (
      typeof value !== 'number' &&
      typeof value !== 'string' &&
      typeof value !== 'bigint'
    )
      throw row.fieldError(grade, `${WHOLE_GRADE} or its string`, value);
    this.#grades.add(row.where, row.id([query]), row.id([document]), value);
  }

  /**
   * The qrels of the rows so far. No row at all is an `EmptyQrelsError`, which
   * names no file: the reader that opened the files says their names in an error
   * of its own, with this one as the cause.
   */
  build(): Qrels {
    return this.#grades.qrels();
  }
}

// The keys, with MTEB's for each one that is left out; `rows` says in the
// error what takes them.
export function qrelsKeys(
  keys: Partial<QrelsKeys> | undefined,
  rows: string,
): QrelsKeys {
  // A host without exactOptionalPropertyTypes can give a key as undefined,
  // which replaces the default here.
  const {
    query,
    document,
    grade,
  }: Readonly<Record<keyof QrelsKeys, string | undefined>> = {
    query: 'query-id',
    document: 'corpus-id',
    grade: 'score',
    ...keys,
  };
  const all = { query, document, grade };
  checkKeys(all, rows);
  return all;
}

/** Refuses an empty key, an undefined one, and a key that two roles take. */
export function checkKeys<Role extends string>(
  keys: Readonly<Record<Role, string | undefined>>,
  format: string,
): asserts keys is Readonly<Record<Role, string>> {
  const roles = Object.entries<string | undefined>(keys);
  for (const [at, [role, key]] of roles.entries()) {
    if (key === undefined || key === '')
      throw new RangeError(
        `The ${role} key of the ${format} is a non-empty string, not ${JSON.stringify(key)}`,
      );
    const other = roles.slice(0, at).find(([, each]) => each === key);
    if (other !== undefined)
      throw new RangeError(
        `The ${format} take one key for each role, and "${key}" is the key of both ${other[0]} and ${role}`,
      );
  }
}
