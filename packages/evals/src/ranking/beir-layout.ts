import type { FileSystem } from '@zukhruf/fs';

import { BeirQrels } from './beir-qrels.ts';
import { CollectionFiles, type Layout } from './layout.ts';
import type { TestCollection } from './test-collection.ts';
import type { SplitData } from './topics-with-qrels.ts';
import type { TopicsData } from './topics.ts';

/** `corpus.jsonl`, `queries.jsonl` and `qrels/<split>.tsv`, as BEIR's GenericDataLoader loads one split of a folder. */
export class BeirLayout implements Layout {
  readonly #split: string;
  readonly #files: CollectionFiles;

  constructor({ split }: { readonly split: string }) {
    this.#split = split;
    this.#files = new CollectionFiles(`qrels/${split}.tsv`, new BeirQrels());
  }

  read(fileSystem: FileSystem): Promise<SplitData> {
    return this.#files.read(fileSystem);
  }

  readTopics(fileSystem: FileSystem): Promise<TopicsData> {
    return this.#files.readTopics(fileSystem);
  }

  write(collection: TestCollection, directory: string): Promise<void> {
    return this.#files.write(collection, directory);
  }

  toJSON(): { readonly format: 'beir'; readonly split: string } {
    return { format: 'beir', split: this.#split };
  }
}
