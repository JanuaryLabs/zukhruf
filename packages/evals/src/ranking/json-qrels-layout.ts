import type { FileSystem } from '@zukhruf/fs';

import { JsonQrels } from './json-qrels.ts';
import { CollectionFiles, type Layout } from './layout.ts';
import { type QueryFormat, type WhenText, orText } from './query-format.ts';
import type { TestCollection } from './test-collection.ts';
import type { SplitData } from './topics-with-qrels.ts';
import type { TopicsData } from './topics.ts';

/** `corpus.jsonl`, `queries.jsonl` and ranx's `qrels.json`. */
export class JsonQrelsLayout<Q = string> implements Layout<Q> {
  readonly #files: CollectionFiles<Q>;

  /** Reads and writes each query with `queries`. */
  constructor(options: { readonly queries: QueryFormat<Q> });
  /** Reads and writes each query as its `text` (`TextQuery`). */
  constructor(...none: WhenText<Q, []>);
  constructor(options?: { readonly queries?: QueryFormat<Q> }) {
    this.#files = new CollectionFiles(
      'qrels.json',
      new JsonQrels(),
      orText(options?.queries),
    );
  }

  read(fileSystem: FileSystem): Promise<SplitData<Q>> {
    return this.#files.read(fileSystem);
  }

  readTopics(fileSystem: FileSystem): Promise<TopicsData<Q>> {
    return this.#files.readTopics(fileSystem);
  }

  write(collection: TestCollection<Q>, directory: string): Promise<void> {
    return this.#files.write(collection, directory);
  }

  toJSON(): { readonly format: 'json' } {
    return { format: 'json' };
  }
}
