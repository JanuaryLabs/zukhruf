import { readFile } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';

import type { SchemaElement } from 'hyparquet';
import { fileWriter, parquetWriteRows } from 'hyparquet-writer';

import {
  DirFileSystem,
  FileNotFoundError,
  type FileSystem,
  isErrno,
} from '@zukhruf/fs';
import {
  type DataFiles,
  type DataFilesPatterns,
  type DataFilesProblem,
  DatasetCard,
  type DatasetConfig,
  type DatasetFiles,
  DatasetRepository,
  RefusedCardError,
} from '@zukhruf/hugging-face';

import { RefusedDataError } from '../refused-data-error.ts';
import type { Document } from './corpus.ts';
import { Drafts } from './drafts.ts';
import { readQrels } from './hf-qrels.ts';
import { JsonLinesFile } from './json-lines-file.ts';
import { type Layout, fulfilled, splitData, topicsData } from './layout.ts';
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
// Its top-level keys take the place of those of the card in a read.
const STANDALONE_YAML = '.huggingface.yaml';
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
// A split name of Hugging Face datasets (datasets/naming.py:29), a copy of
// SPLIT_NAME of @zukhruf/hugging-face (docs/copied-code.md).
const SPLIT = /^\w+(?:\.\w+)*$/;
// The wildcards of fsspec's glob: a path with one names no file to write.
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
 * its files in the order of the card, as `DatasetRepository` of
 * `@zukhruf/hugging-face` resolves them, and its files are JSON Lines or
 * parquet (ranking ADR 0022).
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
    const dataset = await readDataset(fileSystem);
    const qrels = this.#qrels(dataset.card);
    if (qrels === undefined)
      throw noConfig(dataset.card, '"default" or "qrels" for the qrels');
    const files = this.#topicsFiles(dataset);
    const qrelsFiles = this.#files(dataset, qrels);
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
    const dataset = await readDataset(fileSystem);
    return topicsData(
      fileSystem,
      this.#topicsFiles(dataset),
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
   * whole, so a refused row leaves the files as they were. A folder whose
   * `.huggingface.yaml` has `configs` is refused: a read takes those, not the
   * configs that a write merges into `README.md`.
   */
  async write(topics: Topics<Q>, directory: string): Promise<void> {
    const card = await cardToMerge(directory);
    const names = { corpus: this.#corpus(), queries: this.#queries(card) };
    const configs = {
      corpus: card.config(names.corpus),
      queries: card.config(names.queries),
    };
    const paths = {
      corpus:
        configs.corpus === undefined
          ? 'corpus.parquet'
          : this.#written(configs.corpus),
      queries:
        configs.queries === undefined
          ? 'queries.parquet'
          : this.#written(configs.queries),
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

    const withCorpus =
      configs.corpus === undefined
        ? card.withSplit(names.corpus, 'corpus', paths.corpus)
        : card;
    let next =
      configs.queries === undefined
        ? withCorpus.withSplit(names.queries, 'queries', paths.queries)
        : withCorpus;
    if (topics instanceof TopicsWithQrels) {
      const config = this.#qrels(card) ?? 'default';
      const path =
        this.#subset === undefined
          ? `qrels/${this.#split}.parquet`
          : `qrels/${this.#subset}/${this.#split}.parquet`;
      next = next.withSplit(config, this.#split, path);
      await writeParquet(
        await drafts.draft(
          join(directory, card.config(config)?.dataDir ?? '', path),
        ),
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

  #topicsFiles(dataset: DatasetFiles): TopicsFiles {
    return {
      corpus: this.#files(dataset, this.#corpus()),
      queries: this.#files(dataset, this.#queries(dataset.card)),
    };
  }

  #corpus(): string {
    return this.#subset === undefined ? 'corpus' : `${this.#subset}-corpus`;
  }

  // MTEB reads the config `query` when the repository has one
  // (retrieval_dataset_loaders.py:171-175).
  #queries(card: DatasetCard): string {
    if (this.#subset !== undefined) return `${this.#subset}-queries`;
    return card.config('query') === undefined ? 'queries' : 'query';
  }

  // MTEB's v1 repositories name the qrels `default`, and its writer names
  // them `qrels` (retrieval_dataset_loaders.py:191-200, retrieval.py:721).
  #qrels(card: DatasetCard): string | undefined {
    if (this.#subset !== undefined) return `${this.#subset}-qrels`;
    return ['default', 'qrels'].find((name) => card.config(name) !== undefined);
  }

  // The split of the layout or the config's only split, as MTEB's _get_split
  // (retrieval_dataset_loaders.py:123-135), so one corpus serves every split.
  #pick(config: string, splits: DataFiles | DataFilesPatterns) {
    const entries = [...splits];
    const picked =
      entries.length === 1
        ? entries[0]
        : entries.find(([split]) => split === this.#split);
    if (picked === undefined)
      throw new RefusedDataError(
        `The config "${config}" of ${CARD} has no split "${this.#split}", and more than one split: ${[...splits.keys()].join(', ')}`,
      );
    return picked;
  }

  // The files of the config's split, in the order of the card, as datasets'
  // parquet builder walks them by file_idx. The files of a split have one
  // extension, so one reader reads the split.
  #files(dataset: DatasetFiles, config: string): readonly RowFile[] {
    const files = dataset.config(config);
    if (files === undefined) throw noConfig(dataset.card, `"${config}"`);
    if (files.kind === 'refused')
      throw new RefusedDataError(files.problems.map(described).join('; '));
    const [split, names] = this.#pick(config, files.splits);
    const named = `The split "${split}" of the config "${config}"`;
    const extensions = new Set(names.map((name) => extname(name)));
    const read = names.map((name) => {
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
    return read;
  }

  // The one parquet file of the config's split, which write adds rows to: the
  // file that the card names, which may not be there yet.
  #written({ name, dataDir = '', patterns }: DatasetConfig): string {
    if (patterns === undefined)
      throw new RefusedDataError(
        `The config "${name}" of ${CARD} names no data_files, and write adds rows to one parquet file that the card names`,
      );
    const [split, paths] = this.#pick(name, patterns);
    const [path] = paths;
    if (paths.length > 1 || GLOB.test(path) || extname(path) !== '.parquet')
      throw new RangeError(
        `The split "${split}" of the config "${name}" names the paths ${JSON.stringify(paths)}, and write adds rows to one parquet file (.parquet)`,
      );
    return posix.join(dataDir, path);
  }
}

async function readDataset(fileSystem: FileSystem): Promise<DatasetFiles> {
  try {
    return await new DatasetRepository(fileSystem).resolve();
  } catch (error) {
    if (!(error instanceof RefusedCardError)) throw error;
    throw refusedCard(error);
  }
}

// The card that write merges its configs into.
async function cardToMerge(directory: string): Promise<DatasetCard> {
  const text = await readIfAny(join(directory, CARD));
  const yaml = await readIfAny(join(directory, STANDALONE_YAML));
  try {
    const card = DatasetCard.parse(CARD, text ?? '');
    if (yaml !== undefined && replacesConfigs(yaml))
      throw new RefusedDataError(
        `${STANDALONE_YAML} has configs, which take the place of those of ${CARD}: write merges its configs into ${CARD}, so the card that it writes would not be the card that is read`,
      );
    return card;
  } catch (error) {
    if (!(error instanceof RefusedCardError)) throw error;
    throw refusedCard(error);
  }
}

// Whether the YAML has the key configs, also with an empty list: then a card
// with no config and a card with one are read with the same configs.
function replacesConfigs(yaml: string): boolean {
  const none = DatasetCard.parse(CARD, '');
  const one = none.withSplit('corpus', 'corpus', 'corpus.parquet');
  return (
    none.replacedBy(STANDALONE_YAML, yaml).configs.length ===
    one.replacedBy(STANDALONE_YAML, yaml).configs.length
  );
}

function refusedCard(error: RefusedCardError): RefusedDataError {
  return new RefusedDataError(error.message, { cause: error });
}

function noConfig({ configs }: DatasetCard, wanted: string): RefusedDataError {
  const named =
    configs.length === 0
      ? 'it names no configs'
      : `its configs are ${configs.map(({ name }) => name).join(', ')}`;
  return new RefusedDataError(`${CARD} has no config ${wanted}; ${named}`);
}

// Why a config gives no files. The dataset check of @zukhruf/nx says the same
// problems in lines of its own (docs/copied-code.md).
function described(problem: DataFilesProblem): string {
  const config = `The config "${problem.config}"`;
  switch (problem.kind) {
    case 'unmatched-pattern':
      return `The split "${problem.split}" of the config "${problem.config}" names "${problem.pattern}", which matches no data file`;
    case 'unsupported-pattern':
      return `The split "${problem.split}" of the config "${problem.config}" names the glob "${problem.pattern}", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported`;
    case 'unplaced-files':
      return `${config} names no data_files, and the search of datasets leaves out ${problem.files.join(', ')}`;
    case 'unsupported-files':
      return `${config} names no data_files, and the search of datasets finds logs or agent tasks, which are no tables: ${problem.files.join(', ')}`;
    case 'refused-split-name':
      return `${config} names no data_files, and the name of ${problem.file} gives the split "${problem.split}", which has a dash`;
    case 'no-data-files':
      return `${config} names no data_files, and the search of datasets finds no data file`;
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
