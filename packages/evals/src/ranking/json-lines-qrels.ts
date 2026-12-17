import { textRows } from './json-lines-file.ts';
import { Judgments, type QrelsFormat, gradeLines } from './qrels-format.ts';
import type { Qrels } from './qrels.ts';

/** The keys of a JSON Lines grade: its query, its document and its grade. */
export type JsonLinesQrelsKeys = {
  readonly query: string;
  readonly document: string;
  readonly grade: string;
};

/**
 * Qrels as JSON Lines, a JSON object for each grade (ranking ADR 0024). The
 * keys are those of a Hugging Face retrieval dataset, `query-id`,
 * `corpus-id` and `score`, as MTEB's RetrievalDatasetLoader reads them, and
 * a host names its own for any of them.
 */
export class JsonLinesQrels implements QrelsFormat {
  readonly #keys: JsonLinesQrelsKeys;

  /** A key that another role also takes is a RangeError. */
  constructor(keys?: Partial<JsonLinesQrelsKeys>) {
    this.#keys = {
      query: 'query-id',
      document: 'corpus-id',
      grade: 'score',
      ...keys,
    };
    distinct(this.#keys, 'JSON Lines qrels');
  }

  /**
   * Reads each line as MTEB reads a row of its qrels: an id that is a number
   * is its string, and a grade is a whole number or its string, as
   * mteb/scifact writes "1". The other fields of a line are ignored. A line
   * that is not a JSON object is a SyntaxError or a TypeError, an id or a
   * grade of another type a TypeError, and a pair graded twice or text with
   * no line a RangeError, each naming its line.
   */
  parse(text: string): Qrels {
    const { query, document, grade } = this.#keys;
    const grades = new Judgments('JSON Lines qrels');
    for (const row of textRows(text, 'the JSON Lines qrels')) {
      const value = row.field(grade);
      if (typeof value !== 'number' && typeof value !== 'string')
        throw row.typeError(grade, 'a whole number or its string', value);
      grades.add(row.where, row.id([query]), row.id([document]), String(value));
    }
    return grades.qrels();
  }

  /** A line `{ query, document, grade }` for each grade under the keys, the grade a number, each ending with a newline. */
  stringify(qrels: Qrels): string {
    const { query, document, grade } = this.#keys;
    return gradeLines(
      qrels,
      (queryId, documentId, value) =>
        `${JSON.stringify({ [query]: queryId, [document]: documentId, [grade]: value })}\n`,
    );
  }
}

/** Refuses keys of which two roles take one. */
export function distinct(
  keys: Readonly<Record<string, string>>,
  format: string,
): void {
  const roles = Object.entries(keys);
  for (const [at, [role, key]] of roles.entries()) {
    const other = roles.slice(0, at).find(([, each]) => each === key);
    if (other !== undefined)
      throw new RangeError(
        `The ${format} take one key for each role, and "${key}" is the key of both ${other[0]} and ${role}`,
      );
  }
}
