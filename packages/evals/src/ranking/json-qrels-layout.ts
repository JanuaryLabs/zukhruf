import type { FileSystem } from '@zukhruf/fs';

import { JsonQrels } from './json-qrels.ts';
import { CollectionFiles, type Layout } from './layout.ts';
import type { TestCollection } from './test-collection.ts';
import type { SplitData } from './topics-with-qrels.ts';
import type { TopicsData } from './topics.ts';

/** `corpus.jsonl`, `queries.jsonl` and ranx's `qrels.json`. */
export class JsonQrelsLayout implements Layout {
  readonly #files = new CollectionFiles('qrels.json', new JsonQrels());

  read(fileSystem: FileSystem): Promise<SplitData> {
    return this.#files.read(fileSystem);
  }

  readTopics(fileSystem: FileSystem): Promise<TopicsData> {
    return this.#files.readTopics(fileSystem);
  }

  write(collection: TestCollection, directory: string): Promise<void> {
    return this.#files.write(collection, directory);
  }

  toJSON(): { readonly format: 'json' } {
    return { format: 'json' };
  }
}
