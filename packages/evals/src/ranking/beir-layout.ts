import type { FileSystem } from '@zukhruf/fs';

import { BeirQrels } from './beir-qrels.ts';
import { CollectionFiles, type Layout } from './layout.ts';
import { type QueryFormat, type WhenText, orText } from './query-format.ts';
import type { SplitData } from './topics-with-qrels.ts';
import type { Topics, TopicsData } from './topics.ts';

export type BeirSplitOptions = { readonly split: string };

/** `corpus.jsonl`, `queries.jsonl` and `qrels/<split>.tsv`, as BEIR's GenericDataLoader loads one split of a folder. */
export class BeirLayout<Q = string> implements Layout<Q> {
  readonly #split: string;
  readonly #files: CollectionFiles<Q>;

  /**
   * Reads and writes each query with `queries`, or with none as its `text`
   * (`TextQuery`).
   */
  constructor(
    options:
      | (BeirSplitOptions & { readonly queries: QueryFormat<Q> })
      | WhenText<Q, BeirSplitOptions & { readonly queries?: never }>,
  );
  constructor({
    split,
    queries,
  }: BeirSplitOptions & { readonly queries?: QueryFormat<Q> }) {
    this.#split = split;
    this.#files = new CollectionFiles(
      `qrels/${split}.tsv`,
      new BeirQrels(),
      orText(queries),
    );
  }

  read(fileSystem: FileSystem): Promise<SplitData<Q>> {
    return this.#files.read(fileSystem);
  }

  readTopics(fileSystem: FileSystem): Promise<TopicsData<Q>> {
    return this.#files.readTopics(fileSystem);
  }

  write(topics: Topics<Q>, directory: string): Promise<void> {
    return this.#files.write(topics, directory);
  }

  toJSON(): { readonly format: 'beir'; readonly split: string } {
    return { format: 'beir', split: this.#split };
  }
}
