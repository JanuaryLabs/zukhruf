import {
  RefusedValueError,
  RepeatedEntryError,
} from '../refused-data-error.ts';
import { NON_EMPTY } from './empty-id.ts';
import { Qrels } from './qrels.ts';
import { WHOLE_GRADE } from './whole-grade.ts';

/** A file format of qrels: `parse` reads its text, and `stringify` writes the text that `parse` reads back to the same qrels. */
export interface QrelsFormat {
  parse(text: string): Qrels;
  stringify(qrels: Qrels): string;
}

// trec_eval reads a grade with strtol, and pytrec_eval, ranx and BEIR with
// int(): a whole number in decimal digits with an optional sign.
const WHOLE_NUMBER = /^[+-]?\d+$/;

// The grades of qrels as their lines or rows give them, each named by its
// place, such as `line 2` or `qrels.parquet: row 2`.
export class Judgments {
  readonly #grades = new Map<string, Map<string, number>>();

  // The grade as the row holds it, so that a refusal shows a string in quotes
  // and a number with none. A line of BEIR's TSV can hold an empty id, which
  // Qrels refuses too, but with no line.
  add(
    where: string,
    query: string,
    document: string,
    grade: string | number | bigint,
  ): void {
    if (query === '')
      throw new RefusedValueError({
        where,
        what: 'a query id',
        expected: NON_EMPTY,
        given: query,
      });
    if (document === '')
      throw new RefusedValueError({
        where,
        what: `a document id of the query "${query}"`,
        expected: NON_EMPTY,
        given: document,
      });
    const digits = String(grade);
    const value = Number(digits);
    // Digits beyond the safe integers round to a number of 2^53 or more in
    // size, which no Qrels holds.
    if (!WHOLE_NUMBER.test(digits) || !Number.isSafeInteger(value))
      throw new RefusedValueError({
        where,
        what: `the grade of "${document}"`,
        expected: WHOLE_GRADE,
        given: grade,
      });
    const judged = this.#grades.get(query) ?? new Map<string, number>();
    // pytrec_eval refuses a pair listed twice (pytrec_eval/__init__.py:75).
    if (judged.has(document))
      throw new RepeatedEntryError(where, { kind: 'grade', document, query });
    this.#grades.set(query, judged.set(document, value));
  }

  qrels(): Qrels {
    return new Qrels(this.#grades);
  }
}

// A line for each grade of the qrels, in the order of the queries and of
// their documents.
export function gradeLines(
  qrels: Qrels,
  line: (query: string, document: string, grade: number) => string,
): string {
  return [...qrels.queries]
    .flatMap((query) =>
      [...qrels.case(query).expected].map(([document, grade]) =>
        line(query, document, grade),
      ),
    )
    .join('');
}
