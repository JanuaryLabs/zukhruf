import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import type { SchemaElement } from 'hyparquet';
import { fileWriter, parquetWriteRows } from 'hyparquet-writer';

import {
  DirFileSystem,
  FileNotFoundError,
  type FileSystem,
  glob,
  isErrno,
} from '@zukhruf/fs';

import { DatasetCard } from '../hugging-face/dataset-card.ts';
import { pathRefusal } from '../hugging-face/path-refusal.ts';
import { RefusedDataError } from '../refused-data-error.ts';
import type { Document } from './corpus.ts';
import { Drafts } from './drafts.ts';
import { readQrels } from './hf-qrels.ts';
import { JsonLinesFile } from './json-lines-file.ts';
import {
  type Layout,
  fulfilled,
  readText,
  splitData,
  topicsData,
} from './layout.ts';
import { ParquetFile } from './parquet-file.ts';
import type { Qrels } from './qrels.ts';
import { type QueryFormat, type WhenText, orText } from './query-format.ts';
import type { IdFields, Row, RowFile } from './row.ts';
import { type SplitData, TopicsWithQrels } from './topics-with-qrels.ts';
import type { Topics, TopicsData } from './topics.ts';

export type HfDatasetSplitOptions = {
  readonly subset?: string;
  readonly split: string;
};

// The parquet schema of one column: its element, then its children.
type Column = readonly [SchemaElement, ...SchemaElement[]];

type TopicsFiles = {
  readonly corpus: readonly RowFile[];
  readonly queries: readonly RowFile[];
};

// The rows of a shared file that write merges into: a corpus or the queries.
type Rows<T> = {
  has(id: string): boolean;
  get(id: string): T | undefined | Promise<T | undefined>;
} & (AsyncIterable<readonly [string, T]> | Iterable<readonly [string, T]>);

const CARD = 'README.md';
// The card of a repository with no README.md yet: no config and no text.
const NEW_CARD = '---\n---\n';
// MTEB renames _id to id (retrieval_dataset_loaders.py:159-162), and its v2
// repositories write id.
const IDS: IdFields = ['_id', 'id'];
// The parquet schema of each column that write gives a row, one list per
// column as QueryFormat's fields: MTEB's corpus row, whose title a row may
// lack, the _id of a query, and the qrels with a whole-number score.
const string = (name: string, repetition: 'REQUIRED' | 'OPTIONAL'): Column => [
  {
    name,
    type: 'BYTE_ARRAY',
    converted_type: 'UTF8',
    repetition_type: repetition,
  },
];
const CORPUS = [
  string('_id', 'REQUIRED'),
  string('title', 'OPTIONAL'),
  string('text', 'REQUIRED'),
];
const ID = string('_id', 'REQUIRED');
const QRELS = [
  string('query-id', 'REQUIRED'),
  string('corpus-id', 'REQUIRED'),
  [{ name: 'score', type: 'INT64', repetition_type: 'REQUIRED' }],
] satisfies readonly Column[];
// A split name of Hugging Face datasets (datasets/naming.py:29).
const SPLIT = /^\w+(?:\.\w+)*$/;
// The wildcards of fsspec's glob, which datasets resolves a path with.
const GLOB = /[*?[]/;
// The reader of each extension that a split's files may have.
const READERS = new Map<string, (name: string) => RowFile>([
  ['.jsonl', (name) => new JsonLinesFile(name)],
  ['.parquet', (name) => new ParquetFile(name)],
]);

/**
 * One subset and split of a Hugging Face dataset repository: `README.md`
 * names the files of each config in its `configs`, and the layout picks the
 * configs and their split by the names of MTEB's RetrievalDatasetLoader
 * (retrieval_dataset_loaders.py:123-200), `<subset>-corpus`,
 * `<subset>-queries` and `<subset>-qrels`, or with no subset `corpus`,
 * `queries` (or `query`) and `default` (or `qrels`). A split is the list of
 * its files in the order of the card, each glob resolved with `glob` of
 * `@zukhruf/fs`, and its files are JSON Lines or parquet (ranking ADR 0022).
 */
export class HfDatasetLayout<Q = string> implements Layout<Q> {
  readonly #subset: string | undefined;
  readonly #split: string;
  readonly #queryFormat: QueryFormat<Q>;

  /**
   * Reads and writes each query with `queries`, or with none as its `text`
   * (`TextQuery`).
   */
  constructor(
    options:
      | (HfDatasetSplitOptions & { readonly queries: QueryFormat<Q> })
      | WhenText<Q, HfDatasetSplitOptions & { readonly queries?: never }>,
  );
  constructor({
    subset,
    split,
    queries,
  }: HfDatasetSplitOptions & { readonly queries?: QueryFormat<Q> }) {
    if (!SPLIT.test(split))
      throw new RangeError(
        `The split "${split}" is not a split name of Hugging Face datasets (^\\w+(\\.\\w+)*$, so no dash)`,
      );
    this.#subset = subset;
    this.#split = split;
    this.#queryFormat = orText(queries);
  }

  async read(fileSystem: FileSystem): Promise<SplitData<Q>> {
    const card = DatasetCard.parse(CARD, await readText(fileSystem, CARD));
    const names = card.names();
    const qrels = this.#qrels(names);
    if (qrels === undefined)
      throw new RefusedDataError(
        `${CARD} has no config "default" or "qrels" for the qrels; its configs are ${names.join(', ')}`,
      );
    const files = await this.#topicsFiles(card, fileSystem);
    const qrelsFiles = await this.#files(card, qrels, fileSystem);
    const [topics, grades] = await Promise.allSettled([
      topicsData(fileSystem, files, IDS, this.#queryFormat),
      readQrels(fileSystem, qrelsFiles),
    ]);
    return splitData(
      fulfilled(topics),
      fulfilled(grades),
      (query) =>
        `${joinedNames(qrelsFiles)} judges the query "${query}", which ${joinedNames(files.queries)} lacks`,
    );
  }

  /** The corpus and every query of the split; the card needs no qrels config. */
  async readTopics(fileSystem: FileSystem): Promise<TopicsData<Q>> {
    const card = DatasetCard.parse(CARD, await readText(fileSystem, CARD));
    return topicsData(
      fileSystem,
      await this.#topicsFiles(card, fileSystem),
      IDS,
      this.#queryFormat,
    );
  }

  /**
   * Writes the files of this split as parquet and merges its configs into
   * `README.md`, as `push_to_hub(repo, config_name, split)` does, so several
   * writes build one repository: the corpus and the queries go to the files
   * that their configs name, or to the shared `corpus.parquet` and
   * `queries.parquet`, and gain the rows they lack; the qrels of a
   * `TopicsWithQrels` (a `TestCollection` is one) go to
   * `qrels/<subset>/<split>.parquet`, and `Topics` with no grades yet
   * write no qrels and leave the card's qrels config as it is. Each file
   * carries the type of each column in its parquet schema, which datasets and
   * the Hub's viewer read when the card declares no `dataset_info` (ranking
   * ADR 0023): the corpus's `_id`, `title` and `text` and the qrels'
   * `query-id` and `corpus-id` are strings, the qrels' `score` an `INT64`,
   * and the queries' `_id` a string beside the query format's `fields`. Each
   * file is written beside its path and moved onto it once every file is
   * whole, so a refused row leaves the files as they were.
   */
  async write(topics: Topics<Q>, directory: string): Promise<void> {
    const text = await readIfAny(join(directory, CARD));
    const card = DatasetCard.parse(CARD, text ?? NEW_CARD);
    const names = card.names();
    const configs = {
      corpus: this.#corpus(),
      queries: this.#queries(names),
    };
    const paths = {
      corpus: names.includes(configs.corpus)
        ? this.#written(card, configs.corpus)
        : 'corpus.parquet',
      queries: names.includes(configs.queries)
        ? this.#written(card, configs.queries)
        : 'queries.parquet',
    };
    const folder = new DirFileSystem(directory);
    await using drafts = new Drafts();
    await writeParquet(
      await drafts.draft(join(directory, paths.corpus)),
      CORPUS,
      merged(
        folder,
        paths.corpus,
        topics.corpus,
        (row): Document => row.document(),
        (one, other) => one.title === other.title && one.text === other.text,
        (_id, { title, text }) => ({ _id, title, text }),
      ),
    );
    await writeParquet(
      await drafts.draft(join(directory, paths.queries)),
      [ID, ...this.#queryFormat.fields],
      merged(
        folder,
        paths.queries,
        topics.queries,
        (row) => row.query(this.#queryFormat, IDS),
        // Two queries are the same when they write the same fields.
        (one, other) =>
          JSON.stringify(this.#queryFormat.stringify(one)) ===
          JSON.stringify(this.#queryFormat.stringify(other)),
        (_id, query) => ({ _id, ...this.#queryFormat.stringify(query) }),
      ),
    );

    const withCorpus = names.includes(configs.corpus)
      ? card
      : card.withSplit(configs.corpus, 'corpus', paths.corpus);
    let next = names.includes(configs.queries)
      ? withCorpus
      : withCorpus.withSplit(configs.queries, 'queries', paths.queries);
    if (topics instanceof TopicsWithQrels) {
      const config = this.#qrels(names) ?? 'default';
      const path =
        this.#subset === undefined
          ? `qrels/${this.#split}.parquet`
          : `qrels/${this.#subset}/${this.#split}.parquet`;
      next = next.withSplit(config, this.#split, path);
      await writeParquet(
        await drafts.draft(join(directory, path)),
        QRELS,
        qrelsRows(topics.qrels),
      );
    }
    await drafts.write(join(directory, CARD), [next.toString()]);
    await drafts.commit();
  }

  toJSON(): {
    readonly format: 'hf';
    readonly subset?: string;
    readonly split: string;
  } {
    return this.#subset === undefined
      ? { format: 'hf', split: this.#split }
      : { format: 'hf', subset: this.#subset, split: this.#split };
  }

  async #topicsFiles(
    card: DatasetCard,
    fileSystem: FileSystem,
  ): Promise<TopicsFiles> {
    return {
      corpus: await this.#files(card, this.#corpus(), fileSystem),
      queries: await this.#files(card, this.#queries(card.names()), fileSystem),
    };
  }

  #corpus(): string {
    return this.#subset === undefined ? 'corpus' : `${this.#subset}-corpus`;
  }

  // MTEB reads the config `query` when the repository has one
  // (retrieval_dataset_loaders.py:171-175).
  #queries(names: readonly string[]): string {
    if (this.#subset !== undefined) return `${this.#subset}-queries`;
    return names.includes('query') ? 'query' : 'queries';
  }

  // MTEB's v1 repositories name the qrels `default`, and its writer names
  // them `qrels` (retrieval_dataset_loaders.py:191-200, retrieval.py:721).
  #qrels(names: readonly string[]): string | undefined {
    if (this.#subset !== undefined) return `${this.#subset}-qrels`;
    return ['default', 'qrels'].find((name) => names.includes(name));
  }

  // The split of the config, the split of the layout or the config's only
  // split, as MTEB's _get_split (retrieval_dataset_loaders.py:123-135), so
  // one corpus serves every split; and its paths in the order of the card,
  // each relative to its folder.
  #splitPaths(
    card: DatasetCard,
    config: string,
  ): { readonly split: string; readonly paths: readonly string[] } {
    const files = card.dataFiles(config);
    if (files === undefined)
      throw new RefusedDataError(
        `${CARD} has no config "${config}"; its configs are ${card.names().join(', ')}`,
      );
    const splits = [...files];
    const picked =
      splits.length === 1
        ? splits[0]
        : splits.find(([split]) => split === this.#split);
    if (picked === undefined)
      throw new RefusedDataError(
        `The config "${config}" of ${CARD} has no split "${this.#split}", and more than one split: ${[...files.keys()].join(', ')}`,
      );
    const [split, paths] = picked;
    for (const path of paths) {
      const refusal = pathRefusal(CARD, { config, split, path });
      if (refusal !== undefined) throw refusal;
    }
    return { split, paths };
  }

  // The files of the config's split, in the order of the card, as datasets'
  // parquet builder walks them by file_idx: a path with no wildcard is opened
  // by its name, with no listing, and a glob gives its matches in the order
  // of glob (fs ADR 0017). The files of a split have one extension, so one
  // reader reads the split.
  async #files(
    card: DatasetCard,
    config: string,
    fileSystem: FileSystem,
  ): Promise<readonly RowFile[]> {
    const { split, paths } = this.#splitPaths(card, config);
    const named = `The split "${split}" of the config "${config}"`;
    const matches = await Promise.allSettled(
      paths.map(async (path) => {
        if (!GLOB.test(path)) return [path];
        const found = await glob(fileSystem, path);
        if (found.length === 0)
          throw new RefusedDataError(
            `${named} names the glob "${path}", which matches no file`,
          );
        return found;
      }),
    );
    const names = matches.flatMap(fulfilled);
    if (names.length === 0)
      throw new RefusedDataError(`${named} names no file`);
    const extensions = new Set(names.map((name) => extname(name)));
    const files = names.map((name) => {
      const reader = READERS.get(extname(name));
      if (reader === undefined)
        throw new RefusedDataError(
          `${named} names "${name}", which is neither JSON Lines (.jsonl) nor parquet (.parquet)`,
        );
      return reader(name);
    });
    if (extensions.size > 1)
      throw new RefusedDataError(
        `${named} names files of the extensions ${[...extensions].join(' and ')}, and one split is read in one form`,
      );
    return files;
  }

  // The one parquet file of the config's split, which write adds rows to.
  #written(card: DatasetCard, config: string): string {
    const { split, paths } = this.#splitPaths(card, config);
    const [path] = paths;
    if (
      path === undefined ||
      paths.length > 1 ||
      GLOB.test(path) ||
      extname(path) !== '.parquet'
    )
      throw new RangeError(
        `The split "${split}" of the config "${config}" names the paths ${JSON.stringify(paths)}, and write adds rows to one parquet file (.parquet)`,
      );
    return path;
  }
}

function joinedNames(files: readonly RowFile[]): string {
  return files.map(({ name }) => name).join(', ');
}

async function readIfAny(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
}

// Writes the rows to the file with the schema of the columns: the root, then
// each column's elements in the order of the columns.
async function writeParquet(
  filename: string,
  columns: readonly Column[],
  rows:
    AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>,
): Promise<void> {
  await parquetWriteRows({
    writer: fileWriter(filename),
    columns: columns.map(([{ name }]) => ({ name })),
    schema: [{ name: 'root', num_children: columns.length }, ...columns.flat()],
    rows,
  });
}

// A row for each grade, in the order of the queries and of their documents;
// parquet's INT64 takes a bigint.
function* qrelsRows(qrels: Qrels): Generator<Record<string, unknown>> {
  for (const query of qrels.queries)
    for (const [document, score] of qrels.case(query).expected)
      yield { 'query-id': query, 'corpus-id': document, score: BigInt(score) };
}

// The rows of the shared file and of this split: the file's rows in one
// pass, then each row that the file lacks; a row that the file holds with
// other fields is refused, since another split reads it. A file that is not
// there yet holds no row.
async function* merged<T>(
  fileSystem: FileSystem,
  path: string,
  rows: Rows<T>,
  read: (row: Row) => T,
  same: (one: T, other: T) => boolean,
  record: (id: string, value: T) => Record<string, unknown>,
): AsyncGenerator<Record<string, unknown>> {
  const held = new Set<string>();
  try {
    for await (const { row } of new ParquetFile(path).rows(fileSystem)) {
      const id = row.newId(held, IDS);
      held.add(id);
      const value = read(row);
      const written = rows.has(id) ? await rows.get(id) : undefined;
      if (written !== undefined && !same(value, written))
        throw new RangeError(
          `${path} holds the row "${id}" with other fields: other splits read it, so a write adds the rows that the file lacks and changes none`,
        );
      yield record(id, value);
    }
  } catch (error) {
    // Only the open of the file, before its first row, finds no file.
    if (!(error instanceof FileNotFoundError)) throw error;
  }
  for await (const [id, value] of rows)
    if (!held.has(id)) yield record(id, value);
}
