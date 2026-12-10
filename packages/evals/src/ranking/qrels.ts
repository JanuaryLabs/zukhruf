import { QrelsCase } from './qrels-case.ts';

// trec_eval splits a line on C's isspace (get_qrels.c:230-281).
const TREC_SPACE = /[ \t\n\v\f\r]+/;
const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);
// trec_eval reads a grade with strtol, and pytrec_eval, ranx and BEIR with
// int(): a whole number in decimal digits with an optional sign.
const WHOLE_NUMBER = /^[+-]?[0-9]+$/;

/**
 * Query relevance judgments: for each query, the whole-number grade of each
 * judged document (trec_eval get_qrels.c, ranx Qrels). A grade below 0 is in
 * the pool but unjudged.
 */
export class Qrels {
  readonly queries: ReadonlySet<string>;
  readonly #cases: ReadonlyMap<string, QrelsCase>;

  constructor(grades: ReadonlyMap<string, ReadonlyMap<string, number>>) {
    if (grades.size === 0)
      throw new RangeError('Qrels hold one query or more, not none');
    const cases = new Map<string, QrelsCase>();
    for (const [query, documents] of grades) {
      if (documents.size === 0)
        throw new RangeError(
          `The query "${query}" of the qrels has one judged document or more, not none`,
        );
      cases.set(
        query,
        new QrelsCase({ expected: new Map(documents), weight: 1 }),
      );
    }
    this.#cases = cases;
    this.queries = new Set(cases.keys());
  }

  /** Reads TREC qrels lines, `query iteration document grade`, as trec_eval reads them. */
  static fromTrec(text: string): Qrels {
    const grades = new Judgments('the TREC qrels');
    // trec_eval's main branch (5a3423cf) skips a UTF-8 byte order mark
    // (input_utils.c:224-233).
    const lines = (
      text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text
    ).split('\n');
    for (const [index, line] of lines.entries()) {
      const fields = line.split(TREC_SPACE).filter((field) => field !== '');
      const [query, , document, grade] = fields;
      if (query === undefined || query.startsWith('#')) continue;
      if (fields.length !== 4 || document === undefined || grade === undefined)
        throw new RangeError(
          `Line ${index + 1} of the TREC qrels has 4 fields, query iteration document grade, not ${fields.length}: ${JSON.stringify(line)}`,
        );
      grades.add(index + 1, query, document, grade);
    }
    return grades.qrels();
  }

  /** Reads BEIR's qrels TSV, a header and then `query<TAB>document<TAB>grade` rows, as BEIR's GenericDataLoader reads it. */
  static fromBeir(tsv: string): Qrels {
    const grades = new Judgments("BEIR's qrels TSV");
    const lines = tsv.split('\n');
    // A newline ends the last row and starts no row of its own.
    if (lines.at(-1) === '') lines.pop();
    // BEIR's next(reader) skips the first line, whatever it holds
    // (beir/datasets/data_loader.py:126).
    for (const [index, line] of lines.entries()) {
      if (index === 0) continue;
      const fields = line.replace(/\r$/, '').split('\t');
      const [query, document, grade] = fields;
      if (query === undefined || document === undefined || grade === undefined)
        throw new RangeError(
          `Line ${index + 1} of BEIR's qrels TSV has 3 fields split by tabs, query document grade, not ${fields.length}: ${JSON.stringify(line)}`,
        );
      // BEIR reads the file with csv.reader and its default quote character
      // (data_loader.py:121-125), so a field that starts with a double quote
      // is a quoted field there, and another text here.
      if (fields.some((field) => field.startsWith('"')))
        throw new RangeError(
          `Line ${index + 1} of BEIR's qrels TSV has a field that starts with a double quote, which BEIR reads as a quoted field: ${JSON.stringify(line)}`,
        );
      grades.add(index + 1, query, document, grade);
    }
    return grades.qrels();
  }

  /** Reads ranx's qrels JSON, `{ query: { document: grade } }`. */
  static fromJson(text: string): Qrels {
    const value: unknown = JSON.parse(text);
    if (!isObject(value))
      throw new TypeError(
        `ranx's qrels JSON is an object of queries, not ${JSON.stringify(value)}`,
      );
    const grades = new Map<string, Map<string, number>>();
    for (const [query, documents] of Object.entries(value)) {
      if (!isObject(documents))
        throw new TypeError(
          `The judgments of the query "${query}" are an object of documents, not ${JSON.stringify(documents)}`,
        );
      const judged = new Map<string, number>();
      for (const [document, grade] of Object.entries(documents)) {
        if (typeof grade !== 'number')
          throw new TypeError(
            `The grade of "${document}" is a whole number, not ${JSON.stringify(grade)}`,
          );
        judged.set(document, grade);
      }
      grades.set(query, judged);
    }
    return new Qrels(grades);
  }

  /** The case of the query that `RankingComparer` scores, with the weight 1. */
  case(query: string): QrelsCase {
    const found = this.#cases.get(query);
    if (found === undefined)
      throw new RangeError(`The qrels hold no query "${query}"`);
    return found;
  }

  /** TREC qrels lines, `query 0 document grade`, each ending with a newline. */
  toTrec(): string {
    return this.#lines(
      (query, document, grade) =>
        `${trecId(query)} 0 ${trecId(document)} ${grade}\n`,
    );
  }

  /** BEIR's qrels TSV: the header `query-id\tcorpus-id\tscore`, then a row for each grade. */
  toBeir(): string {
    return (
      'query-id\tcorpus-id\tscore\n' +
      this.#lines(
        (query, document, grade) =>
          `${tsvId(query)}\t${tsvId(document)}\t${grade}\n`,
      )
    );
  }

  /** ranx's qrels JSON with a 2-space indent, ending with a newline. */
  toJson(): string {
    const object = Object.fromEntries(
      [...this.#cases].map(([query, { expected }]) => [
        query,
        Object.fromEntries(expected),
      ]),
    );
    return `${JSON.stringify(object, null, 2)}\n`;
  }

  #lines(
    line: (query: string, document: string, grade: number) => string,
  ): string {
    return [...this.#cases]
      .flatMap(([query, { expected }]) =>
        [...expected].map(([document, grade]) => line(query, document, grade)),
      )
      .join('');
  }
}

// The grades of a qrels file as its lines give them.
class Judgments {
  readonly #file: string;
  readonly #grades = new Map<string, Map<string, number>>();

  constructor(file: string) {
    this.#file = file;
  }

  add(line: number, query: string, document: string, grade: string): void {
    if (!WHOLE_NUMBER.test(grade))
      throw new TypeError(
        `Line ${line} of ${this.#file}: the grade of "${document}" is a whole number, not ${JSON.stringify(grade)}`,
      );
    const judged = this.#grades.get(query) ?? new Map<string, number>();
    // pytrec_eval refuses a pair listed twice (pytrec_eval/__init__.py:75).
    if (judged.has(document))
      throw new RangeError(
        `Line ${line} of ${this.#file} grades the document "${document}" of the query "${query}" a second time`,
      );
    this.#grades.set(query, judged.set(document, Number(grade)));
  }

  qrels(): Qrels {
    if (this.#grades.size === 0)
      throw new RangeError(`${upperFirst(this.#file)} hold no judgment`);
    return new Qrels(this.#grades);
  }
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Each character that a TREC reader splits on: trec_eval's isspace, and
// Python's str.isspace of pytrec_eval's, ranx's and ir_measures' split(),
// which also holds U+001C to U+001F, U+0085 and the Unicode spaces.
function splitByAReader(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    /\s/u.test(character) || (code >= 0x1c && code <= 0x1f) || code === 0x85
  );
}

function trecId(id: string): string {
  if (id === '' || [...id].some(splitByAReader))
    throw new RangeError(
      `A TREC file cannot hold the id ${JSON.stringify(id)}: a reader splits a line on white space`,
    );
  return id;
}

// Python's text mode reads \r as a line break too, and BEIR's csv.reader
// splits on the tab and unquotes a field that starts with a double quote.
function tsvId(id: string): string {
  if (/[\t\n\r]/.test(id) || id.startsWith('"'))
    throw new RangeError(
      `BEIR's qrels TSV cannot hold the id ${JSON.stringify(id)}: a reader splits a row on a tab or a line break, and unquotes a field that starts with a double quote`,
    );
  return id;
}
