import { type FileHandle, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { FileSystem } from '@zukhruf/fs';

import { type IdFields, JsonLines } from './json-lines.ts';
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
    return splitData(
      {
        corpus: new JsonLines(CORPUS, corpus),
        queries: new JsonLines(QUERIES, queries),
        qrels: this.#format.parse(qrels),
      },
      ['_id'],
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
export async function readTogether(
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

/**
 * The parts of a split from the rows of its corpus and its queries, whose
 * ids are in the fields `ids`, and its qrels. Only the queries that the qrels
 * judge are kept, and a judged query that the queries lack is refused with
 * the message `lackedQuery` gives.
 */
export function splitData(
  files: {
    readonly corpus: JsonLines;
    readonly queries: JsonLines;
    readonly qrels: SplitData['qrels'];
  },
  ids: IdFields,
  lackedQuery: (query: string) => string,
): SplitData {
  const corpus = new Map<string, Document>();
  for (const row of files.corpus)
    corpus.set(row.newId(corpus, ids), {
      title: row.title(),
      text: row.text(),
    });

  const all = new Map<string, string>();
  for (const row of files.queries) all.set(row.newId(all, ids), row.text());
  // BEIR keeps the queries of the qrels, in their order, and fails on one
  // that queries.jsonl lacks (data_loader.py:87).
  const queries = new Map<string, string>();
  for (const query of files.qrels.queries) {
    const text = all.get(query);
    if (text === undefined) throw new RangeError(lackedQuery(query));
    queries.set(query, text);
  }

  return { corpus, queries, qrels: files.qrels };
}
