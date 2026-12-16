import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { type FileSystem, isErrno } from '@zukhruf/fs';

import { DatasetCard, type Features } from '../hugging-face/dataset-card.ts';
import { JsonLinesQrels } from './json-lines-qrels.ts';
import { type IdFields, JsonLines, type Row } from './json-lines.ts';
import { type Layout, readTogether, splitData, topicsData } from './layout.ts';
import { type QueryFormat, type WhenText, orText } from './query-format.ts';
import { type SplitData, TopicsWithQrels } from './topics-with-qrels.ts';
import type { Document, Topics, TopicsData } from './topics.ts';

type Options = { readonly subset?: string; readonly split: string };

type TopicsPaths = { readonly corpus: string; readonly queries: string };

type Paths = TopicsPaths & { readonly qrels: string };

const CARD = 'README.md';
// The card of a repository with no README.md yet: no config, no dataset_info
// and no text.
const NEW_CARD = '---\n---\n';
// MTEB renames _id to id (retrieval_dataset_loaders.py:159-162), and its v2
// repositories write id.
const IDS: IdFields = ['_id', 'id'];
// The columns of the corpus and of the qrels that write gives each row:
// MTEB's corpus row, and the score a number (JsonLinesQrels.stringify).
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

/**
 * One subset and split of a Hugging Face dataset repository: `README.md`
 * names the files of each config in its `configs`, and the layout picks the
 * configs and their split by the names of MTEB's RetrievalDatasetLoader
 * (retrieval_dataset_loaders.py:123-200), `<subset>-corpus`,
 * `<subset>-queries` and `<subset>-qrels`, or with no subset `corpus`,
 * `queries` (or `query`) and `default` (or `qrels`).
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
    const paths = this.#paths(card);
    const [corpus, queries, qrels] = await readTogether(fileSystem, [
      paths.corpus,
      paths.queries,
      paths.qrels,
    ]);
    return splitData(
      {
        corpus: new JsonLines(paths.corpus, corpus),
        queries: new JsonLines(paths.queries, queries),
        qrels: new JsonLinesQrels(paths.qrels).parse(qrels),
      },
      IDS,
      this.#queryFormat,
      (query) =>
        `${paths.qrels} judges the query "${query}", which ${paths.queries} lacks`,
    );
  }

  /** The corpus and every query of the split; the card needs no qrels config. */
  async readTopics(fileSystem: FileSystem): Promise<TopicsData<Q>> {
    const card = DatasetCard.parse(CARD, await readText(fileSystem, CARD));
    const paths = this.#topicsPaths(card);
    const [corpus, queries] = await readTogether(fileSystem, [
      paths.corpus,
      paths.queries,
    ]);
    return topicsData(
      {
        corpus: new JsonLines(paths.corpus, corpus),
        queries: new JsonLines(paths.queries, queries),
      },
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
   * config it writes.
   */
  async write(topics: Topics<Q>, directory: string): Promise<void> {
    const text = await readIfAny(join(directory, CARD));
    const card = DatasetCard.parse(CARD, text ?? NEW_CARD);
    const names = card.names();
    const configs = {
      corpus: this.#corpus(),
      queries: this.#queries(names),
    };
    const paths: TopicsPaths = {
      corpus: names.includes(configs.corpus)
        ? this.#path(card, configs.corpus)
        : 'corpus.jsonl',
      queries: names.includes(configs.queries)
        ? this.#path(card, configs.queries)
        : 'queries.jsonl',
    };
    const corpus = await merged(
      directory,
      paths.corpus,
      topics.corpus,
      (row): Document => ({ title: row.title(), text: row.text() }),
      (one, other) => one.title === other.title && one.text === other.text,
      // JSON.stringify leaves out a title that is undefined.
      (_id, { title, text }) => JSON.stringify({ _id, title, text }),
    );
    const queries = await merged(
      directory,
      paths.queries,
      topics.queries,
      (row) => row.query(this.#queryFormat, IDS),
      // Two queries are the same when they write the same fields.
      (one, other) =>
        JSON.stringify(this.#queryFormat.stringify(one)) ===
        JSON.stringify(this.#queryFormat.stringify(other)),
      (_id, query) =>
        JSON.stringify({ _id, ...this.#queryFormat.stringify(query) }),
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
    const files: [path: string, text: string][] = [
      [paths.corpus, corpus],
      [paths.queries, queries],
    ];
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
      files.push([path, new JsonLinesQrels(path).stringify(topics.qrels)]);
    }

    await Promise.all(
      files.map(([path]) =>
        mkdir(dirname(join(directory, path)), { recursive: true }),
      ),
    );
    await Promise.all(
      files.map(([path, text]) => writeFile(join(directory, path), text)),
    );
    await writeFile(join(directory, CARD), next.toString());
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

  #paths(card: DatasetCard): Paths {
    const names = card.names();
    const qrels = this.#qrels(names);
    if (qrels === undefined)
      throw new RangeError(
        `${CARD} has no config "default" or "qrels" for the qrels; its configs are ${names.join(', ')}`,
      );
    return { ...this.#topicsPaths(card), qrels: this.#path(card, qrels) };
  }

  #topicsPaths(card: DatasetCard): TopicsPaths {
    return {
      corpus: this.#path(card, this.#corpus()),
      queries: this.#path(card, this.#queries(card.names())),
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

  // The file of the config's split: the split of the layout, or the
  // config's only split, as MTEB's _get_split (retrieval_dataset_loaders.py:
  // 123-135), so one corpus serves every split.
  #path(card: DatasetCard, config: string): string {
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
    const paths = files.get(split) ?? [];
    const [path] = paths;
    if (path === undefined || paths.length > 1)
      throw new RangeError(
        `The split "${split}" of the config "${config}" names ${paths.length} files, and HfDatasetLayout reads one file for each split`,
      );
    if (GLOB.test(path))
      throw new RangeError(
        `The split "${split}" of the config "${config}" names the glob "${path}", and HfDatasetLayout reads named files only: a FileSystem of @zukhruf/fs lists no files`,
      );
    if (!path.endsWith('.jsonl'))
      throw new RangeError(
        `The split "${split}" of the config "${config}" names "${path}", and HfDatasetLayout reads JSON Lines files (.jsonl) only`,
      );
    return path;
  }
}

async function readText(fileSystem: FileSystem, name: string): Promise<string> {
  await using file = await fileSystem.open(name);
  return await file.readFile('utf8');
}

async function readIfAny(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
}

// The rows of the shared file and the rows of this split, in JSON Lines: a
// row the file lacks is added after the file's rows, and a row the file holds
// with other fields is refused, since another split reads it.
async function merged<T>(
  directory: string,
  path: string,
  rows: ReadonlyMap<string, T>,
  read: (row: Row) => T,
  same: (one: T, other: T) => boolean,
  line: (id: string, value: T) => string,
): Promise<string> {
  const all = new Map<string, T>();
  const text = await readIfAny(join(directory, path));
  if (text !== undefined)
    for (const row of new JsonLines(path, text))
      all.set(row.newId(all, IDS), read(row));
  for (const [id, value] of rows) {
    const held = all.get(id);
    if (held !== undefined && !same(held, value))
      throw new RangeError(
        `${path} holds the row "${id}" with other fields: other splits read it, so a write adds the rows that the file lacks and changes none`,
      );
    all.set(id, value);
  }
  return [...all].map(([id, value]) => `${line(id, value)}\n`).join('');
}
