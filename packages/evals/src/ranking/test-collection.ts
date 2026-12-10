import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Qrels } from './qrels.ts';

type Document = { readonly title: string | undefined; readonly text: string };

/**
 * The files of a test collection in a folder: `qrels/<split>.tsv` (BEIR) or
 * `qrels.json` (ranx) beside `corpus.jsonl` and `queries.jsonl`.
 */
export type Layout =
  | { readonly format: 'beir'; readonly split: string }
  | { readonly format: 'json' };

/**
 * The corpus, the queries and the qrels of a retrieval eval, as BEIR's
 * GenericDataLoader loads one split of a folder: the queries are the queries
 * that the qrels judge.
 */
export class TestCollection {
  readonly corpus: ReadonlyMap<string, Document>;
  readonly queries: ReadonlyMap<string, string>;
  readonly qrels: Qrels;

  constructor({
    corpus,
    queries,
    qrels,
  }: {
    readonly corpus: ReadonlyMap<string, Document>;
    readonly queries: ReadonlyMap<string, string>;
    readonly qrels: Qrels;
  }) {
    // BEIR's load() reads the first document of the corpus
    // (beir/datasets/data_loader.py:79), so it fails on a folder with none.
    if (corpus.size === 0)
      throw new RangeError(
        'The corpus of a test collection holds one document or more, not none',
      );
    for (const query of qrels.queries)
      if (!queries.has(query))
        throw new RangeError(
          `The qrels of the test collection judge the query "${query}", which its queries lack`,
        );
    for (const query of queries.keys())
      if (!qrels.queries.has(query))
        throw new RangeError(
          `The test collection holds the query "${query}", which its qrels do not judge`,
        );
    this.corpus = new Map(corpus);
    this.queries = new Map(queries);
    this.qrels = qrels;
  }

  /**
   * Parses the JSON Lines text of a BEIR corpus and of its queries, and keeps
   * the queries that the qrels judge, in the order of the qrels. The qrels
   * come parsed, from `Qrels.fromBeir`, `fromJson` or `fromTrec`.
   */
  static fromBeir({
    corpus,
    queries,
    qrels,
  }: {
    readonly corpus: string;
    readonly queries: string;
    readonly qrels: Qrels;
  }): TestCollection {
    return parse(
      { corpus, queries, qrels },
      {
        corpus: 'the corpus',
        queries: 'the queries',
        lackedQuery: (query) =>
          `The qrels judge the query "${query}", which the queries lack`,
      },
    );
  }

  /**
   * Reads `corpus.jsonl`, `queries.jsonl`, and `qrels/<split>.tsv` (BEIR) or
   * `qrels.json` (ranx) of a folder, and keeps the queries that the qrels
   * judge.
   */
  static async read(
    directory: string,
    layout: Layout,
  ): Promise<TestCollection> {
    const files = paths(directory, layout);
    const [corpus, queries, qrels] = await Promise.all([
      readFile(files.corpus, 'utf8'),
      readFile(files.queries, 'utf8'),
      readFile(files.qrels, 'utf8'),
    ]);
    return parse(
      {
        corpus,
        queries,
        qrels:
          layout.format === 'beir'
            ? Qrels.fromBeir(qrels)
            : Qrels.fromJson(qrels),
      },
      {
        corpus: files.corpus,
        queries: files.queries,
        lackedQuery: (query) =>
          `${files.qrels} judges the query "${query}", which ${files.queries} lacks`,
      },
    );
  }

  /** Writes the files that `read` reads with the same layout. */
  async write(directory: string, layout: Layout): Promise<void> {
    const files = paths(directory, layout);
    const qrels =
      layout.format === 'beir' ? this.qrels.toBeir() : this.qrels.toJson();
    const corpus = [...this.corpus].map(
      // JSON.stringify leaves out a title that is undefined.
      ([_id, { title, text }]) => `${JSON.stringify({ _id, title, text })}\n`,
    );
    const queries = [...this.queries].map(
      ([_id, text]) => `${JSON.stringify({ _id, text })}\n`,
    );
    await mkdir(dirname(files.qrels), { recursive: true });
    await Promise.all([
      writeFile(files.corpus, corpus.join('')),
      writeFile(files.queries, queries.join('')),
      writeFile(files.qrels, qrels),
    ]);
  }
}

function paths(directory: string, layout: Layout) {
  return {
    corpus: join(directory, 'corpus.jsonl'),
    queries: join(directory, 'queries.jsonl'),
    qrels:
      layout.format === 'beir'
        ? join(directory, 'qrels', `${layout.split}.tsv`)
        : join(directory, 'qrels.json'),
  };
}

// What the errors of parse name: the files of read, or the parts of fromBeir.
type Names = {
  readonly corpus: string;
  readonly queries: string;
  readonly lackedQuery: (query: string) => string;
};

function parse(
  texts: {
    readonly corpus: string;
    readonly queries: string;
    readonly qrels: Qrels;
  },
  names: Names,
): TestCollection {
  const corpus = new Map<string, Document>();
  for (const row of new JsonLines(names.corpus, texts.corpus)) {
    const title = row.field('title');
    if (title !== undefined && typeof title !== 'string')
      throw row.typeError('title', 'a string or missing', title);
    corpus.set(row.newId(corpus), { title, text: row.text() });
  }

  const all = new Map<string, string>();
  for (const row of new JsonLines(names.queries, texts.queries))
    all.set(row.newId(all), row.text());
  // BEIR keeps the queries of the qrels, in their order, and fails on one
  // that queries.jsonl lacks (data_loader.py:87).
  const queries = new Map<string, string>();
  for (const query of texts.qrels.queries) {
    const text = all.get(query);
    if (text === undefined) throw new RangeError(names.lackedQuery(query));
    queries.set(query, text);
  }

  return new TestCollection({ corpus, queries, qrels: texts.qrels });
}

// The rows of a JSON Lines text, each a JSON object, as BEIR reads them with
// json.loads, line by line.
class JsonLines implements Iterable<Row> {
  readonly #name: string;
  readonly #text: string;

  constructor(name: string, text: string) {
    this.#name = name;
    this.#text = text;
  }

  *[Symbol.iterator](): Iterator<Row> {
    const lines = this.#text.split('\n');
    // A newline ends the last line and starts no line of its own.
    if (lines.at(-1) === '') lines.pop();
    for (const [index, line] of lines.entries()) {
      const where = `Line ${index + 1} of ${this.#name}`;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new SyntaxError(`${where} is not JSON: ${JSON.stringify(line)}`, {
          cause: error,
        });
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new TypeError(
          `${where} is a JSON object, not ${JSON.stringify(value)}`,
        );
      yield new Row(where, value);
    }
  }
}

class Row {
  readonly #where: string;
  readonly #value: object;

  constructor(where: string, value: object) {
    this.#where = where;
    this.#value = value;
  }

  field(name: string): unknown {
    const own: unknown = Object.getOwnPropertyDescriptor(
      this.#value,
      name,
    )?.value;
    return own;
  }

  // A number _id is its string, as BEIR's Hugging Face loader
  // (beir/datasets/data_loader_hf.py:119, :142) and mteb's beir.ts:35 cast
  // it; BEIR's generic loader keeps the number, which no qrels line matches.
  newId(seen: ReadonlyMap<string, unknown>): string {
    const value = this.field('_id');
    if (typeof value !== 'string' && typeof value !== 'number')
      throw this.typeError('_id', 'a string or a number', value);
    const id = String(value);
    if (seen.has(id))
      throw new RangeError(
        `${this.#where} holds the _id "${id}" a second time`,
      );
    return id;
  }

  text(): string {
    const value = this.field('text');
    if (typeof value !== 'string')
      throw this.typeError('text', 'a string', value);
    return value;
  }

  typeError(name: string, expected: string, value: unknown): TypeError {
    return new TypeError(
      `${this.#where}: ${name} is ${expected}, not ${JSON.stringify(value)}`,
    );
  }
}
