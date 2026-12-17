import { Qrels } from './qrels.ts';

/** A file format of qrels: `parse` reads its text, and `stringify` writes the text that `parse` reads back to the same qrels. */
export interface QrelsFormat {
  parse(text: string): Qrels;
  stringify(qrels: Qrels): string;
}

// trec_eval reads a grade with strtol, and pytrec_eval, ranx and BEIR with
// int(): a whole number in decimal digits with an optional sign.
const WHOLE_NUMBER = /^[+-]?[0-9]+$/;

// The grades of a qrels file as its lines or rows give them, each named by
// its place in the file.
export class Judgments {
  readonly #file: string;
  readonly #grades = new Map<string, Map<string, number>>();

  constructor(file: string) {
    this.#file = file;
  }

  add(where: string, query: string, document: string, grade: string): void {
    if (!WHOLE_NUMBER.test(grade))
      throw new TypeError(
        `${where}: the grade of "${document}" is a whole number, not ${JSON.stringify(grade)}`,
      );
    const judged = this.#grades.get(query) ?? new Map<string, number>();
    // pytrec_eval refuses a pair listed twice (pytrec_eval/__init__.py:75).
    if (judged.has(document))
      throw new RangeError(
        `${where} grades the document "${document}" of the query "${query}" a second time`,
      );
    this.#grades.set(query, judged.set(document, Number(grade)));
  }

  qrels(): Qrels {
    if (this.#grades.size === 0)
      throw new RangeError(`${upperFirst(this.#file)} hold no judgment`);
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

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
