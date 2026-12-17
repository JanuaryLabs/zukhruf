import { type FileHandle, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import {
  DirFileSystem,
  FileNotFoundError,
  type FileSystem,
  glob,
  isErrno,
} from '@zukhruf/fs';

import { DatasetCard, type Features } from '../hugging-face/dataset-card.ts';
import type { Document } from './corpus.ts';
import { Drafts } from './drafts.ts';
import { qrelsLines, readQrels } from './hf-qrels.ts';
import { JsonLinesFile, jsonLines } from './json-lines-file.ts';
import {
  type Layout,
  corpusLine,
  fulfilled,
  readText,
  splitData,
  topicsData,
} from './layout.ts';
import { ParquetFile } from './parquet-file.ts';
import { type QueryFormat, type WhenText, orText } from './query-format.ts';
import type { IdFields, Row, RowFile } from './row.ts';
import { type SplitData, TopicsWithQrels } from './topics-with-qrels.ts';
import type { Topics, TopicsData } from './topics.ts';

type Options = { readonly subset?: string; readonly split: string };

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
// The card of a repository with no README.md yet: no config, no dataset_info
// and no text.
const NEW_CARD = '---\n---\n';
// MTEB renames _id to id (retrieval_dataset_loaders.py:159-162), and its v2
// repositories write id.
const IDS: IdFields = ['_id', 'id'];
// The columns of the corpus and of the qrels that write gives each row:
// MTEB's corpus row, and the score a number (qrelsLines).
const CORPUS: Features = new Map([
  ['_id', { dtype: 'string' }],
  ['title', { dtype: 'string' }],
  ['text', { dtype: 'string' }],
]);
const QRELS: Features = new Map([
  ['query-id', { dtype: 'string' }],
  ['corpus-id', { dtype: 'string' }],
  ['score', { dtype: 'int64' }],
]);
// A split name of Hugging Face datasets (datasets/naming.py:29).
const SPLIT = /^\w+(\.\w+)*$/;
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

  /** Reads and writes each query with `queries`. */
  constructor(options: Options & { readonly queries: QueryFormat<Q> });
  /** Reads and writes each query as its `text` (`TextQuery`). */
  constructor(options: WhenText<Q, Options>);
  constructor({
    subset,
    split,
    queries,
  }: Options & { readonly queries?: QueryFormat<Q> }) {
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
      throw new RangeError(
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
   * Writes the files of this split and merges its configs into `README.md`,
   * as `push_to_hub(repo, config_name, split)` does, so several writes build
   * one repository: the corpus and the queries go to the files that their
   * configs name, or to the shared `corpus.jsonl` and `queries.jsonl`, and
   * gain the rows they lack; the qrels of a `TopicsWithQrels` (a
   * `TestCollection` is one) go to `qrels/<subset>/<split>.jsonl`, and
   * `Topics` with no grades yet write no qrels and leave the card's qrels
   * config as it is. The card declares the features of each config it writes
   * in `dataset_info`: the corpus's `_id`, `title` and `text`, the queries'
   * `_id` and the query format's `features`, and the qrels' `query-id`,
   * `corpus-id` and `score`, as `push_to_hub` declares the features of each
   * config it writes. Each file is streamed beside its path and moved onto it
   * once every file is whole, so a refused row leaves the files as they were.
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
        : 'corpus.jsonl',
      queries: names.includes(configs.queries)
        ? this.#written(card, configs.queries)
        : 'queries.jsonl',
    };
    const folder = new DirFileSystem(directory);
    await using drafts = new Drafts();
    await drafts.write(
      join(directory, paths.corpus),
      merged(
        folder,
        paths.corpus,
        topics.corpus,
        (row): Document => row.document(),
        (one, other) => one.title === other.title && one.text === other.text,
        corpusLine,
      ),
    );
    await drafts.write(
      join(directory, paths.queries),
      merged(
        folder,
        paths.queries,
        topics.queries,
        (row) => row.query(this.#queryFormat, IDS),
        // Two queries are the same when they write the same fields.
        (one, other) =>
          JSON.stringify(this.#queryFormat.stringify(one)) ===
          JSON.stringify(this.#queryFormat.stringify(other)),
        (_id, query) =>
          `${JSON.stringify({ _id, ...this.#queryFormat.stringify(query) })}\n`,
      ),
    );

    const withCorpus = names.includes(configs.corpus)
      ? card
      : card.withSplit(configs.corpus, 'corpus', paths.corpus);
    const withQueries = names.includes(configs.queries)
      ? withCorpus
      : withCorpus.withSplit(configs.queries, 'queries', paths.queries);
    let next = withQueries
      .withFeatures(configs.corpus, CORPUS)
      .withFeatures(
        configs.queries,
        new Map([['_id', { dtype: 'string' }], ...this.#queryFormat.features]),
      );
    // withSplit changes only the configs and withFeatures only dataset_info,
    // which the card sorts by config_name, so the qrels config added last
    // gives the card that adding it beside the corpus and the queries gives.
    if (topics instanceof TopicsWithQrels) {
      const config = this.#qrels(names) ?? 'default';
      const path =
        this.#subset === undefined
          ? `qrels/${this.#split}.jsonl`
          : `qrels/${this.#subset}/${this.#split}.jsonl`;
      next = next
        .withSplit(config, this.#split, path)
        .withFeatures(config, QRELS);
      await drafts.write(join(directory, path), [qrelsLines(topics.qrels)]);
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
  // one corpus serves every split; and its paths in the order of the card.
  #splitPaths(
    card: DatasetCard,
    config: string,
  ): { readonly split: string; readonly paths: readonly string[] } {
    const files = card.dataFiles(config);
    if (files === undefined)
      throw new RangeError(
        `${CARD} has no config "${config}"; its configs are ${card.names().join(', ')}`,
      );
    const splits = [...files.keys()];
    let split: string | undefined;
    if (files.has(this.#split)) split = this.#split;
    else if (splits.length === 1) split = splits[0];
    if (split === undefined)
      throw new RangeError(
        `The config "${config}" of ${CARD} has no split "${this.#split}", and more than one split: ${splits.join(', ')}`,
      );
    return { split, paths: files.get(split) ?? [] };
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
          throw new RangeError(
            `${named} names the glob "${path}", which matches no file`,
          );
        return found;
      }),
    );
    const names = matches.flatMap(fulfilled);
    if (names.length === 0) throw new RangeError(`${named} names no file`);
    const extensions = new Set(names.map((name) => extname(name)));
    for (const name of names)
      if (!READERS.has(extname(name)))
        throw new RangeError(
          `${named} names "${name}", which is neither JSON Lines (.jsonl) nor parquet (.parquet)`,
        );
    if (extensions.size > 1)
      throw new RangeError(
        `${named} names files of the extensions ${[...extensions].join(' and ')}, and one split is read in one form`,
      );
    return names.map((name) => READERS.get(extname(name))!(name));
  }

  // The one JSON Lines file of the config's split, which write adds rows to.
  #written(card: DatasetCard, config: string): string {
    const { split, paths } = this.#splitPaths(card, config);
    const [path] = paths;
    if (
      path === undefined ||
      paths.length > 1 ||
      GLOB.test(path) ||
      extname(path) !== '.jsonl'
    )
      throw new RangeError(
        `The split "${split}" of the config "${config}" names the paths ${JSON.stringify(paths)}, and write adds rows to one JSON Lines file (.jsonl)`,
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

async function openIfAny(
  fileSystem: FileSystem,
  name: string,
): Promise<FileHandle | undefined> {
  try {
    return await fileSystem.open(name);
  } catch (error) {
    if (error instanceof FileNotFoundError) return undefined;
    throw error;
  }
}

// The lines of the shared file and of this split, in JSON Lines: the file's
// rows in one pass, then each row that the file lacks; a row that the file
// holds with other fields is refused, since another split reads it.
async function* merged<T>(
  fileSystem: FileSystem,
  path: string,
  rows: Rows<T>,
  read: (row: Row) => T,
  same: (one: T, other: T) => boolean,
  line: (id: string, value: T) => string,
): AsyncGenerator<string> {
  const held = new Set<string>();
  await using file = await openIfAny(fileSystem, path);
  if (file !== undefined)
    for await (const { row } of jsonLines(file, path)) {
      const id = row.newId(held, IDS);
      held.add(id);
      const value = read(row);
      const written = rows.has(id) ? await rows.get(id) : undefined;
      if (written !== undefined && !same(value, written))
        throw new RangeError(
          `${path} holds the row "${id}" with other fields: other splits read it, so a write adds the rows that the file lacks and changes none`,
        );
      yield line(id, value);
    }
  for await (const [id, value] of rows)
    if (!held.has(id)) yield line(id, value);
}
