import { type FileHandle, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { FileSystem } from '@zukhruf/fs';

import { type IdFields, JsonLines } from './json-lines.ts';
import type { QrelsFormat } from './qrels-format.ts';
import type { QueryFormat } from './query-format.ts';
import { type SplitData, TopicsWithQrels } from './topics-with-qrels.ts';
import type { Document, Topics, TopicsData } from './topics.ts';

/**
 * The files of a test collection, a Data Mapper between its parts and a
 * folder: `read` reads the corpus, the queries and the qrels from a file
 * system, `readTopics` reads the corpus and every query of a folder that has
 * no qrels yet and opens no qrels file, and `write` writes the files that
 * `read` reads back to the same parts: the corpus and the queries of any
 * `Topics`, and the qrels only of a `TopicsWithQrels` (a `TestCollection`
 * is one), so `readTopics` reads back topics with no grades yet. Whether
 * the queries are documents of the corpus is not in the files: the host
 * declares it when it builds the `Topics` or the `TestCollection`. Each
 * query is a `Q`, which the layout's `QueryFormat` reads from its row and
 * writes back (ranking ADR 0019).
 */
export interface Layout<Q = string> {
  read(fileSystem: FileSystem): Promise<SplitData<Q>>;
  readTopics(fileSystem: FileSystem): Promise<TopicsData<Q>>;
  write(topics: Topics<Q>, directory: string): Promise<void>;
  /** The description of the layout, which a host keys a result by. */
  toJSON(): { readonly format: string };
}

const CORPUS = 'corpus.jsonl';
const QUERIES = 'queries.jsonl';
const IDS: IdFields = ['_id'];

// corpus.jsonl and queries.jsonl beside the qrels file of a layout, as BEIR's
// GenericDataLoader loads one split of a folder: read keeps the queries that
// the qrels judge, and readTopics, which opens no qrels file, every query.
export class CollectionFiles<Q> {
  readonly #qrels: string;
  readonly #format: QrelsFormat;
  readonly #queries: QueryFormat<Q>;

  constructor(qrels: string, format: QrelsFormat, queries: QueryFormat<Q>) {
    this.#qrels = qrels;
    this.#format = format;
    this.#queries = queries;
  }

  async read(fileSystem: FileSystem): Promise<SplitData<Q>> {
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
      IDS,
      this.#queries,
      (query) =>
        `${this.#qrels} judges the query "${query}", which ${QUERIES} lacks`,
    );
  }

  async readTopics(fileSystem: FileSystem): Promise<TopicsData<Q>> {
    const [corpus, queries] = await readTogether(fileSystem, [CORPUS, QUERIES]);
    return topicsData(
      {
        corpus: new JsonLines(CORPUS, corpus),
        queries: new JsonLines(QUERIES, queries),
      },
      IDS,
      this.#queries,
    );
  }

  // The qrels file is written only for topics that hold qrels: a Topics has
  // no grades yet, and no stand-in grade is made for it (ranking ADR 0018).
  async write(topics: Topics<Q>, directory: string): Promise<void> {
    const corpus = [...topics.corpus].map(
      // JSON.stringify leaves out a title that is undefined.
      ([_id, { title, text }]) => `${JSON.stringify({ _id, title, text })}\n`,
    );
    const queries = [...topics.queries].map(
      ([_id, query]) =>
        `${JSON.stringify({ _id, ...this.#queries.stringify(query) })}\n`,
    );
    const files: [name: string, text: string][] = [
      [CORPUS, corpus.join('')],
      [QUERIES, queries.join('')],
    ];
    if (topics instanceof TopicsWithQrels)
      files.push([this.#qrels, this.#format.stringify(topics.qrels)]);
    await Promise.all(
      files.map(([name]) =>
        mkdir(dirname(join(directory, name)), { recursive: true }),
      ),
    );
    await Promise.all(
      files.map(([name, text]) => writeFile(join(directory, name), text)),
    );
  }
}

// Opens the files together and reads each as UTF-8. When an open rejects, the
// handles that the other opens gave are closed, and the read rejects with the
// error of the first file in the order of the names.
export function readTogether(
  fileSystem: FileSystem,
  names: readonly [string, string],
): Promise<[string, string]>;
export function readTogether(
  fileSystem: FileSystem,
  names: readonly [string, string, string],
): Promise<[string, string, string]>;
export async function readTogether(
  fileSystem: FileSystem,
  names: readonly string[],
): Promise<string[]> {
  await using handles = new AsyncDisposableStack();
  const opened = await Promise.allSettled(
    names.map((name) => fileSystem.open(name)),
  );
  for (const result of opened)
    if (result.status === 'fulfilled') handles.use(result.value);
  const files = opened.map(handle);
  return await Promise.all(files.map((file) => file.readFile('utf8')));
}

function handle(opened: PromiseSettledResult<FileHandle>): FileHandle {
  if (opened.status === 'rejected') throw opened.reason;
  return opened.value;
}

/**
 * The corpus and the queries of a collection from the rows of their files,
 * whose ids are in the fields `ids`: every query, which `format` parses, in
 * the order of its file.
 */
export function topicsData<Q>(
  files: { readonly corpus: JsonLines; readonly queries: JsonLines },
  ids: IdFields,
  format: QueryFormat<Q>,
): TopicsData<Q> {
  const corpus = new Map<string, Document>();
  for (const row of files.corpus)
    corpus.set(row.newId(corpus, ids), {
      title: row.title(),
      text: row.text(),
    });
  const queries = new Map<string, Q>();
  for (const row of files.queries)
    queries.set(row.newId(queries, ids), row.query(format, ids));
  return { corpus, queries };
}

/**
 * The parts of a split from the rows of its corpus and its queries, whose
 * ids are in the fields `ids`, and its qrels; `format` parses each query.
 * Only the queries that the qrels judge are kept, and a judged query that the
 * queries lack is refused with the message `lackedQuery` gives.
 */
export function splitData<Q>(
  files: {
    readonly corpus: JsonLines;
    readonly queries: JsonLines;
    readonly qrels: SplitData['qrels'];
  },
  ids: IdFields,
  format: QueryFormat<Q>,
  lackedQuery: (query: string) => string,
): SplitData<Q> {
  const { corpus, queries: all } = topicsData(files, ids, format);
  // BEIR keeps the queries of the qrels, in their order, and fails on one
  // that queries.jsonl lacks (data_loader.py:87).
  const queries = new Map<string, Q>();
  for (const query of files.qrels.queries) {
    // A Q may be undefined, so has() tells a lacked query from it.
    if (!all.has(query)) throw new RangeError(lackedQuery(query));
    queries.set(query, all.get(query)!);
  }

  return { corpus, queries, qrels: files.qrels };
}
