import type { FileSystem } from '@zukhruf/fs';

import { JsonQrels, parseJsonQrels } from './json-qrels.ts';
import { CollectionFiles, type Layout } from './layout.ts';
import type { QrelsFormat } from './qrels-format.ts';
import { type QueryFormat, type WhenText, orText } from './query-format.ts';
import type { SplitData } from './topics-with-qrels.ts';
import type { Topics, TopicsData } from './topics.ts';

const QRELS = 'qrels.json';

// JsonQrels knows no file, so its error of text that is not JSON names the
// format; the layout knows the file and names it.
const FORMAT: QrelsFormat = {
  parse: (text) => parseJsonQrels(text, QRELS),
  stringify: (qrels) => new JsonQrels().stringify(qrels),
};

/** `corpus.jsonl`, `queries.jsonl` and ranx's `qrels.json`. */
export class JsonQrelsLayout<Q = string> implements Layout<Q> {
  readonly #files: CollectionFiles<Q>;

  /** Reads and writes each query with `queries`. */
  constructor(options: { readonly queries: QueryFormat<Q> });
  /** Reads and writes each query as its `text` (`TextQuery`). */
  constructor(...none: WhenText<Q, []>);
  constructor(options?: { readonly queries?: QueryFormat<Q> }) {
    this.#files = new CollectionFiles(QRELS, FORMAT, orText(options?.queries));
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

  toJSON(): { readonly format: 'json' } {
    return { format: 'json' };
  }
}
