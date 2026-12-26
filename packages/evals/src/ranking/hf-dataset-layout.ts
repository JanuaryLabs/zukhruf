import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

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
import { type FolderListing, folded, listFolder } from './folder-listing.ts';
import {
  type Claim,
  GLOB,
  NamedFiles,
  type Part,
  SHARED,
  below,
  splitPath,
} from './hf-named-files.ts';
import { readQrels } from './hf-qrels.ts';
import { JsonLinesFile } from './json-lines-file.ts';
import { type Layout, fulfilled, splitData, topicsData } from './layout.ts';
import { ParquetFile } from './parquet-file.ts';
import type { Qrels } from './qrels.ts';
import { type QueryFormat, type WhenText, orText } from './query-format.ts';
import type { IdFields, Row, RowFile } from './row.ts';
import { TestCollection } from './test-collection.ts';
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

// The rows that a file holds for the split of a write: every row of the
// split's own file, or the rows of a shared file that the split reads.
type Held = {
  readonly path: string;
  readonly keeps: (id: string) => boolean;
};

// What write starts from: the files that the card names, and the queries file
// of each split of this subset's config, as the card has it.
type Folder = {
  readonly directory: string;
  readonly files: DirFileSystem;
  readonly listing: FolderListing;
  readonly named: NamedFiles;
  readonly corpus: string;
  readonly queries: ReadonlyMap<string, string>;
};

// The queries file of a write, and the queries that it takes along.
type QueriesPlan = {
  readonly card: DatasetCard;
  readonly path: string;
  /** Other splits may read the file, since grades tell its queries apart. */
  readonly isShared: boolean;
  /** The file that the split reads now, and the ids of its rows to keep. */
  readonly from: string;
  readonly kept: ReadonlySet<string>;
  /** The queries that the grades of the split judge. */
  readonly judged: ReadonlySet<string>;
  /** A query of the shared file that the split reads or leaves, which no split judges after the write. */
  readonly unjudged: string | undefined;
};

// Every path that write writes, and the card that names it.
type Plan = {
  readonly card: DatasetCard;
  readonly corpus: string;
  readonly queries: QueriesPlan;
  readonly qrels:
    { readonly config: string; readonly path: string } | undefined;
};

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
    const qrels = this.#qrels(dataset.card, this.#subset);
    if (qrels === undefined)
      throw noConfig(dataset.card, '"default" or "qrels" for the qrels');
    const files = this.#topicsFiles(dataset);
    const qrelsFiles = this.#files(dataset, qrels, this.#split);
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
   * writes build one repository. The corpus goes to the file that its config
   * names, or to the shared `corpus.parquet`, and gains the rows it lacks. The
   * qrels of a `TopicsWithQrels` (a `TestCollection` is one) go to
   * `qrels/<subset>/<split>.parquet`, and `Topics` with no grades yet write no
   * qrels. Only the qrels say which queries of a shared file are of a split, so
   * a `TestCollection` shares `queries.parquet`, and other topics go to the
   * file of their split alone, `queries/<subset>/<split>.parquet`, or the file
   * that the card gives to that split alone.
   *
   * It writes into the folders and cards that ranking ADR 0027 lists. Any other
   * is a `RangeError` that names the folder and says what the host can do, or,
   * where `read` refuses the card or a file too, the `RefusedDataError` of
   * `read`. The whole write is planned and checked before the first file
   * changes, so a refused write leaves the folder as it was.
   *
   * Each file carries the type of each column in its parquet schema, which
   * datasets and the Hub's viewer read when the card declares no `dataset_info`
   * (ranking ADR 0023): the corpus's `_id`, `title` and `text` and the qrels'
   * `query-id` and `corpus-id` are strings, the qrels' `score` an `INT64`,
   * and the queries' `_id` a string beside the query format's `fields`. Each
   * file is written beside its path and moved onto it once every file is
   * whole, so a refused row leaves the files as they were. A folder whose
   * `.huggingface.yaml` has `configs` is refused: a read takes those, not the
   * configs that a write merges into `README.md`.
   */
  async write(topics: Topics<Q>, directory: string): Promise<void> {
    this.#checkNames(directory);
    const folder = await this.#classified(directory);
    const plan = await this.#planned(folder, topics);
    await this.#check(folder, plan, topics);

    const { corpus, queries, qrels } = plan;
    await using drafts = new Drafts();
    await writeParquet(
      await drafts.draft(join(directory, corpus)),
      CORPUS,
      merged(
        folder,
        { path: corpus, keeps: () => true },
        topics.corpus,
        (row): Document => row.document(),
        (one, other) => one.title === other.title && one.text === other.text,
        (_id, { title, text }) => ({ _id, title, text }),
      ),
    );
    await writeParquet(
      await drafts.draft(join(directory, queries.path)),
      [ID, ...this.#queryFormat.fields],
      merged(
        folder,
        { path: queries.from, keeps: (id) => queries.kept.has(id) },
        topics.queries,
        (row) => row.query(this.#queryFormat, IDS),
        // Two queries are the same when they write the same fields.
        (one, other) =>
          JSON.stringify(this.#queryFormat.stringify(one)) ===
          JSON.stringify(this.#queryFormat.stringify(other)),
        (_id, query) => ({ _id, ...this.#queryFormat.stringify(query) }),
      ),
    );
    if (qrels !== undefined && topics instanceof TopicsWithQrels)
      await writeParquet(
        await drafts.draft(join(directory, qrels.path)),
        QRELS,
        qrelsRows(topics.qrels),
      );
    await drafts.write(join(directory, CARD), [plan.card.toString()]);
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
      corpus: this.#files(dataset, this.#corpus(), this.#split),
      queries: this.#files(
        dataset,
        this.#queries(dataset.card, this.#subset),
        this.#split,
      ),
    };
  }

  #corpus(): string {
    return this.#subset === undefined ? 'corpus' : `${this.#subset}-corpus`;
  }

  // MTEB reads the config `query` when the repository has one
  // (retrieval_dataset_loaders.py:171-175).
  #queries(card: DatasetCard, subset: string | undefined): string {
    if (subset !== undefined) return `${subset}-queries`;
    return card.config('query') === undefined ? 'queries' : 'query';
  }

  // MTEB's v1 repositories name the qrels `default`, and its writer names
  // them `qrels` (retrieval_dataset_loaders.py:191-200, retrieval.py:721).
  #qrels(card: DatasetCard, subset: string | undefined): string | undefined {
    if (subset !== undefined) return `${subset}-qrels`;
    return ['default', 'qrels'].find((name) => card.config(name) !== undefined);
  }

  // The asked split or the config's only split, as MTEB's _get_split
  // (retrieval_dataset_loaders.py:123-135), so one corpus serves every split.
  #pick(config: string, asked: string, splits: DataFiles | DataFilesPatterns) {
    const entries = [...splits];
    const picked =
      entries.length === 1
        ? entries[0]
        : entries.find(([split]) => split === asked);
    if (picked === undefined)
      throw new RefusedDataError(
        `The config "${config}" of ${CARD} has no split "${asked}", and more than one split: ${[...splits.keys()].join(', ')}`,
      );
    return picked;
  }

  #splits(dataset: DatasetFiles, config: string): DataFiles {
    const files = dataset.config(config);
    if (files === undefined) throw noConfig(dataset.card, `"${config}"`);
    if (files.kind === 'refused')
      throw new RefusedDataError(files.problems.map(described).join('; '));
    return files.splits;
  }

  // The files of the config's split, in the order of the card, as datasets'
  // parquet builder walks them by file_idx. The files of a split have one
  // extension, so one reader reads the split.
  #files(
    dataset: DatasetFiles,
    config: string,
    asked: string,
  ): readonly RowFile[] {
    const splits = this.#splits(dataset, config);
    const [split, names] = this.#pick(config, asked, splits);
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

  // The names of this write, before a look at the folder. posix.join drops an
  // empty or "." subset, and ".." leaves the folder of the queries.
  #checkNames(directory: string): void {
    if (this.#split === SHARED)
      throw refusal(
        directory,
        `write takes no split "${SHARED}": the queries config of the card gives that name to the file that several splits share`,
        'give the split another name',
      );
    const path = splitPath('queries', this.#subset, this.#split);
    if (
      this.#subset !== undefined &&
      (path.split('/').at(-2) !== this.#subset ||
        GLOB.test(path) ||
        extname(this.#subset) === '.parquet')
    )
      throw refusal(
        directory,
        `the subset "${this.#subset}" gives no folder of its own below queries/ and qrels/: a subset is one name of a folder, with no wildcard (* ? [) and no .parquet at its end`,
        RENAME_SUBSET,
      );
    try {
      DatasetCard.parse(CARD, '').withSplit(this.#corpus(), this.#split, path);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw refusal(directory, error.message, RENAME_SUBSET, {
        cause: error,
      });
    }
  }

  // What the folder holds. Each split of the configs that write merges into
  // names one parquet file, and each config of the retrieval dataset resolves,
  // so every file has the splits that read it.
  async #classified(directory: string): Promise<Folder> {
    const card = await cardToMerge(directory);
    const files = new DirFileSystem(directory);
    const listing = await listFolder(directory);
    const corpus = card.config(this.#corpus());
    const queries = card.config(this.#queries(card, this.#subset));
    const folder = {
      directory,
      files,
      listing,
      corpus:
        corpus === undefined
          ? 'corpus.parquet'
          : below(corpus, this.#written(directory, corpus)),
      queries: new Map(
        queries === undefined
          ? []
          : Array.from(declared(directory, queries), ([split, paths]) => {
              const fault = unwritable(queries.name, split, paths);
              if (fault !== undefined)
                throw refusal(directory, fault, NAME_FILES);
              return [split, paths[0]];
            }),
      ),
      named: new NamedFiles(card, listing.files),
    };
    checkResolved(folder, folder.named);
    return folder;
  }

  async #planned(folder: Folder, topics: Topics<Q>): Promise<Plan> {
    const { card } = folder.named;
    const queries = await this.#plannedQueries(folder, topics);
    const corpus = this.#corpus();
    const merged =
      card.config(corpus) === undefined
        ? queries.card.withSplit(corpus, 'corpus', folder.corpus)
        : queries.card;
    if (!(topics instanceof TopicsWithQrels))
      return { card: merged, corpus: folder.corpus, queries, qrels: undefined };
    const qrels = this.#qrels(card, this.#subset) ?? 'default';
    const path = splitPath('qrels', this.#subset, this.#split);
    return {
      card: merged.withSplit(qrels, this.#split, path),
      corpus: folder.corpus,
      queries,
      qrels: { config: qrels, path: below(card.config(qrels), path) },
    };
  }

  // A split stays in the file that it reads alone, and a test collection in a
  // shared one. Any other write gets the file of its split alone.
  async #plannedQueries(
    { named, files, queries }: Folder,
    topics: Topics<Q>,
  ): Promise<QueriesPlan> {
    const { card } = named;
    const name = this.#queries(card, this.#subset);
    const config = card.config(name);
    const isGraded = topics instanceof TestCollection;
    const grades = await this.#grades(named, this.#subset, files);
    const own = splitPath('queries', this.#subset, this.#split);
    const alone: QueriesPlan = {
      card: card.withSplit(name, this.#split, own),
      path: below(config, own),
      isShared: false,
      from: below(config, own),
      kept: new Set(),
      judged:
        topics instanceof TopicsWithQrels
          ? topics.qrels.queries
          : (grades.get(this.#split) ?? new Set()),
      unjudged: undefined,
    };
    const [only] = queries.size === 1 ? queries.keys() : [];
    const reader = only ?? this.#split;
    const current =
      config === undefined && isGraded
        ? 'queries.parquet'
        : queries.get(reader);
    if (current === undefined) return alone;

    const from = below(config, current);
    const held = await heldIds(named, from, files);
    const isShared =
      config === undefined ||
      named.isShared(from) ||
      (only !== undefined &&
        [...grades].some(
          ([split, ids]) => split !== only && !ids.isDisjointFrom(held),
        ));
    if (!isShared)
      return reader === this.#split
        ? { ...alone, card, path: from, from, kept: held }
        : alone;

    const marked = await this.#marked(named, from, alone.judged, files);
    const unjudged = [...held].find((id) => !marked.has(id));
    if (isGraded)
      return {
        ...alone,
        card:
          config === undefined ? card.withSplit(name, SHARED, current) : card,
        path: from,
        isShared,
        from,
        kept: held,
        unjudged,
      };

    // The split leaves the file with the queries that its grades judge. A
    // reader takes no other split of a config with several, so the card names
    // the file for each graded split that it lacks, and for the split queries,
    // which says that the file is shared. datasets loads no config with a file
    // that nobody makes, so the card stops naming one.
    const names = new Map<string, readonly [string]>();
    if (held.size > 0) names.set(SHARED, [current]);
    for (const [split, path] of queries)
      if (held.size > 0 || path !== current) names.set(split, [path]);
    for (const [split, ids] of grades)
      if (!names.has(split) && !ids.isDisjointFrom(held))
        names.set(split, [current]);
    // Last, since BEIR's loader reads the first split only.
    names.delete(this.#split);
    names.set(this.#split, [own]);
    return {
      ...alone,
      card: card.withSplits(name, names),
      from,
      kept: held.intersection(grades.get(this.#split) ?? new Set()),
      unjudged,
    };
  }

  // The queries that a split of any subset that reads the shared file judges
  // after the write, which gives this split the grades of the topics.
  async #marked(
    named: NamedFiles,
    path: string,
    judged: ReadonlySet<string>,
    files: FileSystem,
  ): Promise<ReadonlySet<string>> {
    const marked = new Set(judged);
    for (const subset of new Set(
      named.claims(path).map(({ subset }) => subset),
    ))
      for (const [split, queries] of await this.#grades(named, subset, files))
        if (subset !== this.#subset || split !== this.#split)
          for (const query of queries) marked.add(query);
    return marked;
  }

  // The queries that the grades of each split of the subset judge. A qrels file
  // that the card names and that is not there yet has no grades.
  async #grades(
    named: NamedFiles,
    subset: string | undefined,
    files: FileSystem,
  ): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
    const grades = new Map<string, ReadonlySet<string>>();
    const config = this.#qrels(named.card, subset);
    const dataset = config === undefined ? undefined : named.dataset(config);
    if (config === undefined || dataset === undefined) return grades;
    for (const split of this.#splits(dataset, config).keys()) {
      const there = this.#files(dataset, config, split).filter(({ name }) =>
        named.onDisk.has(name),
      );
      if (there.length > 0)
        grades.set(split, (await readQrels(files, there)).queries);
    }
    return grades;
  }

  // Compares the folder as it is with the folder as the plan leaves it, and
  // refuses the plan when a split would read queries that are not its own, or
  // would no longer read its own.
  async #check(folder: Folder, plan: Plan, topics: Topics<Q>): Promise<void> {
    const { directory, listing, named: before } = folder;
    const { corpus, queries, qrels } = plan;
    const name = this.#queries(plan.card, this.#subset);
    const written = new Set([
      corpus,
      queries.path,
      ...(qrels ? [qrels.path] : []),
    ]);
    const after = new NamedFiles(plan.card, before.onDisk.union(written));

    for (const path of written) {
      const own = new Map(withFolders(path).map((one) => [folded(one), one]));
      const twin = [...listing.names, ...after.paths]
        .flatMap(withFolders)
        .find((one) => (own.get(folded(one)) ?? one) !== one);
      if (twin !== undefined)
        throw refusal(
          directory,
          `${path} and ${twin} have one name in common on a disk that ignores case and Unicode forms, such as the one of macOS`,
          'give the split or the subset another name, or write into a new folder',
        );
    }
    // Each step before this one took a file that the listing lacks for a file
    // that is not there.
    for (const path of new Set([...before.paths, ...after.paths])) {
      const fault = await listing.fault(path, written);
      if (fault !== undefined) throw refusal(directory, fault, REWRITE);
    }
    checkResolved(folder, after);

    // No split loses its queries, and none gets those of another.
    if (queries.unjudged !== undefined)
      throw refusal(
        directory,
        `${queries.from} holds the query "${queries.unjudged}", which no qrels judge after this write, so nothing says which split it is of`,
        REWRITE,
      );
    const lost = [...queries.judged].find(
      (id) => !queries.kept.has(id) && !topics.queries.has(id),
    );
    if (lost !== undefined)
      throw refusal(
        directory,
        `the qrels of the split "${this.#split}" judge the query "${lost}", which ${queries.path} would lack`,
        REWRITE,
      );

    // Each file that is written has the readers that it should have.
    const isPart = (part: Part) => (claim: Claim) => claim.part === part;
    const isOwn = (config: string) => (claim: Claim) =>
      claim.config === config && claim.split === this.#split;
    const targets = [
      { path: corpus, isReader: isPart('corpus') },
      {
        path: queries.path,
        isReader: queries.isShared ? isPart('queries') : isOwn(name),
      },
      ...(qrels
        ? [
            {
              path: qrels.path,
              isReader: isOwn(qrels.config),
            },
          ]
        : []),
    ];
    for (const { path, isReader } of targets) {
      const other = after.claims(path).find((claim) => !isReader(claim));
      if (other !== undefined)
        throw refusal(
          directory,
          `${path}, where this write puts rows, is also the file of the split "${other.split}" of the config "${other.config}"`,
          NAME_FILES,
        );
      if (before.onDisk.has(path) && before.claims(path).length === 0)
        throw refusal(
          directory,
          `${path} is there, and the card does not name it, so nothing says whose rows it holds`,
          REWRITE,
        );
    }
    if (
      queries.isShared &&
      before.claims(queries.path).some(({ config }) => config !== name) &&
      !before.isShared(queries.path)
    )
      throw refusal(
        directory,
        `the card gives ${queries.path}, where this write puts rows, to one split of another config alone`,
        NAME_FILES,
      );

    // The card names each file of the dataset that is there, and no other.
    const dropped = before.paths.find(
      (path) => before.onDisk.has(path) && after.claims(path).length === 0,
    );
    if (dropped !== undefined)
      throw refusal(
        directory,
        `the card would no longer name ${dropped}, which is there`,
        REWRITE,
      );
    if (
      before.onDisk.has(queries.from) &&
      before.isShared(queries.from) &&
      !after.isShared(queries.from)
    )
      throw refusal(
        directory,
        `${queries.from} holds the queries of several splits, and the card would name it for one`,
        REWRITE,
      );
    for (const config of [name, ...(qrels ? [qrels.config] : [])]) {
      const isPrepared =
        before.card.config(config)?.patterns?.has(this.#split) === true;
      const missing = after.paths
        .filter((path) => !after.onDisk.has(path))
        .flatMap((path) =>
          after.claims(path).map((claim) => ({ path, ...claim })),
        )
        .filter((claim) => claim.config === config);
      // No write makes the file of the split queries once a split has its own.
      const never = missing.find(({ split }) => split === SHARED);
      if (never !== undefined)
        throw refusal(
          directory,
          `the config "${config}" names ${never.path} for the split "${SHARED}", which is not there, and no write would make it`,
          `leave the split "${SHARED}" out of the card, or write into a new folder`,
        );
      const [waits] = isPrepared ? [] : missing;
      if (waits !== undefined)
        throw refusal(
          directory,
          `the config "${config}" names ${waits.path}, which is not there, and does not name the split "${this.#split}"`,
          NAME_FILES,
        );
    }
  }

  // The one parquet file of the config's split, which write adds rows to: the
  // file that the card names, which may not be there yet.
  #written(directory: string, config: DatasetConfig): string {
    const [split, paths] = this.#pick(
      config.name,
      this.#split,
      declared(directory, config),
    );
    const fault = unwritable(config.name, split, paths);
    if (fault !== undefined) throw refusal(directory, fault, NAME_ONE);
    return paths[0];
  }
}

function declared(
  directory: string,
  { name, patterns }: DatasetConfig,
): DataFilesPatterns {
  if (patterns === undefined)
    throw refusal(
      directory,
      `The config "${name}" of ${CARD} names no data_files, and write adds rows to one parquet file that the card names`,
      NAME_ONE,
    );
  return patterns;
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
      throw refusal(
        directory,
        `${STANDALONE_YAML} has configs, which take the place of those of ${CARD}: write merges its configs into ${CARD}, so the card that it writes would not be the card that is read`,
        `move the configs of ${STANDALONE_YAML} into ${CARD}, or write into a new folder`,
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

const REWRITE = 'write every split again, into a new folder';
const NAME_FILES =
  'write into a new folder, or name a file of its own for each split in the card before the first write (DatasetCard.withSplit)';
const NAME_ONE =
  'write into a new folder, or name one parquet file for each split of the config in the card (DatasetCard.withSplit)';
const RENAME_SUBSET = 'give the subset another name';

function refusal(
  directory: string,
  fault: string,
  instead: string,
  options?: ErrorOptions,
): RangeError {
  return new RangeError(
    `write changed nothing in ${directory}: ${fault}. Instead, ${instead}`,
    options,
  );
}

// The path and each folder above it.
function withFolders(path: string): readonly string[] {
  const parts = path.split('/');
  return parts.map((_part, at) => parts.slice(0, at + 1).join('/'));
}

// A config that does not resolve has files that nobody can tell.
function checkResolved(
  { directory }: { readonly directory: string },
  { problems }: NamedFiles,
): void {
  if (problems.length > 0)
    throw refusal(directory, problems.map(described).join('; '), NAME_FILES);
}

function unwritable(
  config: string,
  split: string,
  paths: readonly [string, ...string[]],
): string | undefined {
  const [path] = paths;
  return paths.length > 1 || GLOB.test(path) || extname(path) !== '.parquet'
    ? `The split "${split}" of the config "${config}" names the paths ${JSON.stringify(paths)}, and write adds rows to one parquet file (.parquet)`
    : undefined;
}

function joinedNames(files: readonly RowFile[]): string {
  return files.map(({ name }) => name).join(', ');
}

// The ids of the rows of the file; a file that is not there yet holds none.
async function heldIds(
  { onDisk }: NamedFiles,
  path: string,
  files: FileSystem,
): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  if (onDisk.has(path))
    for await (const { row } of new ParquetFile(path).rows(files))
      ids.add(row.newId(ids, IDS));
  return ids;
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

// The rows held for this split and the rows of this write: the held rows in
// one pass, then each row that they lack; a row that is held with other
// fields is refused, since another split reads it. A file that is not there
// yet holds no row.
async function* merged<T>(
  { directory, files }: Folder,
  { path, keeps }: Held,
  rows: Rows<T>,
  read: (row: Row) => T,
  same: (one: T, other: T) => boolean,
  record: (id: string, value: T) => Record<string, unknown>,
): AsyncGenerator<Record<string, unknown>> {
  const held = new Set<string>();
  try {
    for await (const { row } of new ParquetFile(path).rows(files)) {
      const id = row.newId(held, IDS);
      if (!keeps(id)) continue;
      held.add(id);
      const value = read(row);
      const written = rows.has(id) ? await rows.get(id) : undefined;
      if (written !== undefined && !same(value, written))
        throw refusal(
          directory,
          `${path} holds the row "${id}" with other fields: other splits read it, so a write adds the rows that the file lacks and changes none`,
          'write the row with the fields that the file has, or write every split again, into a new folder',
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
