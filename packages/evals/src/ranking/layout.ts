import { type FileHandle, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { FileSystem } from '@zukhruf/fs';

import type { QrelsFormat } from './qrels-format.ts';
import type { SplitData, TestCollection } from './test-collection.ts';

type Document = { readonly title: string | undefined; readonly text: string };

/**
 * The files of a test collection, a Data Mapper between its parts and a
 * folder: `read` reads the corpus, the queries and the qrels from a file
 * system, and `write` writes the files that `read` reads back to the same
 * parts. Whether the queries are documents of the corpus is not in the
 * files: the host declares it when it builds the `TestCollection`.
 */
export interface Layout {
  read(fileSystem: FileSystem): Promise<SplitData>;
  write(collection: TestCollection, directory: string): Promise<void>;
  /** The description of the layout, which a host keys a result by. */
  toJSON(): { readonly format: string };
}

const CORPUS = 'corpus.jsonl';
const QUERIES = 'queries.jsonl';

// corpus.jsonl and queries.jsonl beside the qrels file of a layout, as BEIR's
// GenericDataLoader loads one split of a folder: the queries are the queries
// that the qrels judge.
export class CollectionFiles {
  readonly #qrels: string;
  readonly #format: QrelsFormat;

  constructor(qrels: string, format: QrelsFormat) {
    this.#qrels = qrels;
    this.#format = format;
  }

  async read(fileSystem: FileSystem): Promise<SplitData> {
    const [corpus, queries, qrels] = await readTogether(fileSystem, [
      CORPUS,
      QUERIES,
      this.#qrels,
    ]);
    return parse(
      { corpus, queries, qrels: this.#format.parse(qrels) },
      (query) =>
        `${this.#qrels} judges the query "${query}", which ${QUERIES} lacks`,
    );
  }

  async write(collection: TestCollection, directory: string): Promise<void> {
    const corpus = [...collection.corpus].map(
      // JSON.stringify leaves out a title that is undefined.
      ([_id, { title, text }]) => `${JSON.stringify({ _id, title, text })}\n`,
    );
    const queries = [...collection.queries].map(
      ([_id, text]) => `${JSON.stringify({ _id, text })}\n`,
    );
    const qrels = join(directory, this.#qrels);
    await mkdir(dirname(qrels), { recursive: true });
    await Promise.all([
      writeFile(join(directory, CORPUS), corpus.join('')),
      writeFile(join(directory, QUERIES), queries.join('')),
      writeFile(qrels, this.#format.stringify(collection.qrels)),
    ]);
  }
}

// Opens the files together and reads each as UTF-8. When an open rejects, the
// handles that the other opens gave are closed, and the read rejects with the
// error of the first file in the order of the names.
async function readTogether(
  fileSystem: FileSystem,
  [corpus, queries, qrels]: readonly [string, string, string],
): Promise<[string, string, string]> {
  await using handles = new AsyncDisposableStack();
  const opened = await Promise.allSettled([
    fileSystem.open(corpus),
    fileSystem.open(queries),
    fileSystem.open(qrels),
  ]);
  for (const result of opened)
    if (result.status === 'fulfilled') handles.use(result.value);
  const files = [
    handle(opened[0]),
    handle(opened[1]),
    handle(opened[2]),
  ] as const;
  return await Promise.all([
    files[0].readFile('utf8'),
    files[1].readFile('utf8'),
    files[2].readFile('utf8'),
  ]);
}

function handle(opened: PromiseSettledResult<FileHandle>): FileHandle {
  if (opened.status === 'rejected') throw opened.reason;
  return opened.value;
}

function parse(
  texts: {
    readonly corpus: string;
    readonly queries: string;
    readonly qrels: SplitData['qrels'];
  },
  lackedQuery: (query: string) => string,
): SplitData {
  const corpus = new Map<string, Document>();
  for (const row of new JsonLines(CORPUS, texts.corpus)) {
    const title = row.field('title');
    if (title !== undefined && typeof title !== 'string')
      throw row.typeError('title', 'a string or missing', title);
    corpus.set(row.newId(corpus), { title, text: row.text() });
  }

  const all = new Map<string, string>();
  for (const row of new JsonLines(QUERIES, texts.queries))
    all.set(row.newId(all), row.text());
  // BEIR keeps the queries of the qrels, in their order, and fails on one
  // that queries.jsonl lacks (data_loader.py:87).
  const queries = new Map<string, string>();
  for (const query of texts.qrels.queries) {
    const text = all.get(query);
    if (text === undefined) throw new RangeError(lackedQuery(query));
    queries.set(query, text);
  }

  return { corpus, queries, qrels: texts.qrels };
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
