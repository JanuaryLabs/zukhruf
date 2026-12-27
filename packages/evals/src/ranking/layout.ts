import { join } from 'node:path';

import type { FileSystem } from '@zukhruf/fs';

import { RefusedDataError } from '../refused-data-error.ts';
import { newId, parseQuery } from './collection-row.ts';
import type { Corpus, Document } from './corpus.ts';
import { Drafts } from './drafts.ts';
import { readCorpus } from './file-corpus.ts';
import { JsonLinesFile } from './json-lines-file.ts';
import type { QrelsFormat } from './qrels-format.ts';
import type { Qrels } from './qrels.ts';
import type { QueryFormat } from './query-format.ts';
import type { IdFields, RowFile } from './row-file.ts';
import { type SplitData, TopicsWithQrels } from './topics-with-qrels.ts';
import type { Topics, TopicsData } from './topics.ts';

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
 * writes back (ranking ADR 0019). A layout reads each file of the corpus and
 * the queries in one pass as a stream, and the corpus keeps the documents in
 * their files (ranking ADR 0022). `read` and `readTopics` refuse what a file
 * holds with a `RefusedDataError`.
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

  // The qrels file is one text that its QrelsFormat parses (ranking ADR 0013).
  async read(fileSystem: FileSystem): Promise<SplitData<Q>> {
    const [topics, qrels] = await Promise.allSettled([
      this.readTopics(fileSystem),
      readText(fileSystem, this.#qrels),
    ]);
    return splitData(
      fulfilled(topics),
      this.#parsed(fulfilled(qrels)),
      (query) =>
        `${this.#qrels}: the qrels judge the query "${query}", which ${QUERIES} lacks`,
    );
  }

  readTopics(fileSystem: FileSystem): Promise<TopicsData<Q>> {
    return topicsData(
      fileSystem,
      {
        corpus: [new JsonLinesFile(CORPUS)],
        queries: [new JsonLinesFile(QUERIES)],
      },
      IDS,
      this.#queries,
    );
  }

  // A format knows no file, so the layout puts the name before its refusal.
  // The cause stays that of the refusal, such as the SyntaxError of JSON.parse.
  #parsed(text: string): Qrels {
    try {
      return this.#format.parse(text);
    } catch (error) {
      if (!(error instanceof RefusedDataError)) throw error;
      throw new RefusedDataError(
        `${this.#qrels}: ${error.message}`,
        'cause' in error ? { cause: error.cause } : {},
      );
    }
  }

  // The qrels file is written only for topics that hold qrels: a Topics has
  // no grades yet, and no stand-in grade is made for it (ranking ADR 0018).
  async write(topics: Topics<Q>, directory: string): Promise<void> {
    await using drafts = new Drafts();
    await drafts.write(join(directory, CORPUS), corpusLines(topics.corpus));
    await drafts.write(
      join(directory, QUERIES),
      [...topics.queries].map(
        ([_id, query]) =>
          `${JSON.stringify({ _id, ...this.#queries.stringify(query) })}\n`,
      ),
    );
    if (topics instanceof TopicsWithQrels)
      await drafts.write(join(directory, this.#qrels), [
        this.#format.stringify(topics.qrels),
      ]);
    await drafts.commit();
  }
}

/** The line of JSON Lines of a document. */
function corpusLine(_id: string, { title, text }: Document): string {
  // JSON.stringify leaves out a title that is undefined.
  return `${JSON.stringify({ _id, title, text })}\n`;
}

async function* corpusLines(corpus: Corpus): AsyncGenerator<string> {
  for await (const [id, document] of corpus) yield corpusLine(id, document);
}

async function readText(fileSystem: FileSystem, name: string): Promise<string> {
  await using file = await fileSystem.open(name);
  return await file.readFile('utf8');
}

/**
 * The value of a settled read, or its error. Reads that run together each
 * close their files, and a caller that takes their values in the order of
 * its files rejects with the error of the first file in that order.
 */
export function fulfilled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

/**
 * The corpus and the queries of a collection from the rows of their files,
 * whose ids are in the fields `ids`: every query, which `format` parses, in
 * the order of its files. The two are read together, and an error is the
 * corpus's before the queries'.
 */
export async function topicsData<Q>(
  fileSystem: FileSystem,
  files: {
    readonly corpus: readonly RowFile[];
    readonly queries: readonly RowFile[];
  },
  ids: IdFields,
  format: QueryFormat<Q>,
): Promise<TopicsData<Q>> {
  const [corpus, queries] = await Promise.allSettled([
    readCorpus(fileSystem, files.corpus, ids),
    readQueries(fileSystem, files.queries, ids, format),
  ]);
  return { corpus: fulfilled(corpus), queries: fulfilled(queries) };
}

async function readQueries<Q>(
  fileSystem: FileSystem,
  files: readonly RowFile[],
  ids: IdFields,
  format: QueryFormat<Q>,
): Promise<ReadonlyMap<string, Q>> {
  const queries = new Map<string, Q>();
  for (const file of files)
    for await (const { row } of file.rows(fileSystem))
      queries.set(newId(row, queries, ids), parseQuery(row, format, ids));
  return queries;
}

/**
 * The parts of a split from its topics and its qrels. Only the queries that
 * the qrels judge are kept, and a judged query that the queries lack is
 * refused with the message `lackedQuery` gives.
 */
export function splitData<Q>(
  { corpus, queries: all }: TopicsData<Q>,
  qrels: Qrels,
  lackedQuery: (query: string) => string,
): SplitData<Q> {
  // BEIR keeps the queries of the qrels, in their order, and fails on one
  // that queries.jsonl lacks (data_loader.py:87).
  // A Q may be undefined, so a box tells a lacked query from it.
  const boxes = new Map([...all].map(([id, query]) => [id, { query }]));
  const queries = new Map<string, Q>();
  for (const id of qrels.queries) {
    const box = boxes.get(id);
    if (box === undefined) throw new RefusedDataError(lackedQuery(id));
    queries.set(id, box.query);
  }

  return { corpus, queries, qrels };
}
