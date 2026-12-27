import { textRows } from './json-lines-rows.ts';
import { QrelsBuilder, type QrelsKeys, qrelsKeys } from './qrels-builder.ts';
import { type QrelsFormat, gradeLines } from './qrels-format.ts';
import type { Qrels } from './qrels.ts';

/**
 * Qrels as JSON Lines, a JSON object for each grade (ranking ADR 0024). The
 * keys are those of a Hugging Face retrieval dataset, `query-id`,
 * `corpus-id` and `score`, as MTEB's RetrievalDatasetLoader reads them, and
 * a host names its own for any of them.
 */
export class JsonLinesQrels implements QrelsFormat {
  readonly #keys: QrelsKeys;

  /** An empty key, an undefined one and a key that another role also takes are each a RangeError. */
  constructor(keys?: Partial<QrelsKeys>) {
    this.#keys = qrelsKeys(keys, 'JSON Lines qrels');
  }

  /**
   * Reads each line as MTEB reads a row of its qrels: an id that is a number
   * is its string, and a grade is a safe integer or its string, as
   * mteb/scifact writes "1". The other fields of a line are ignored. A line
   * that is not a JSON object, an id of another type, an empty id, any other
   * grade and a pair graded twice are each a RefusedDataError that starts with
   * the line, such as `line 2: `, and text with no line is one too.
   */
  parse(text: string): Qrels {
    const qrels = new QrelsBuilder(this.#keys);
    for (const row of textRows(text)) qrels.add(row);
    return qrels.build();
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
