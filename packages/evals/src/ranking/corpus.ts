import { RefusedDataError } from '../refused-data-error.ts';
import { emptyId } from './empty-id.ts';

/** A document of a corpus: its `title`, which a row may lack, and its `text`. */
export type Document = {
  readonly title: string | undefined;
  readonly text: string;
};

/**
 * The documents of a collection by their ids, as ir_datasets' `docs_store()`
 * and `docs_iter()` give them: `size` and `has` read an index in memory,
 * `get` reads one document, and `for await` gives each document in the order
 * of its file (ranking ADR 0022). No id is the empty string, so `has('')` is
 * false (ranking ADR 0029).
 */
export interface Corpus {
  /** The number of documents. */
  readonly size: number;
  has(id: string): boolean;
  /** The document of the id, or `undefined` for an id that the corpus does not hold, as `Map.get` gives it. */
  get(id: string): Promise<Document | undefined>;
  [Symbol.asyncIterator](): AsyncIterator<[id: string, document: Document]>;
}

/**
 * The corpus of a `Map`, in the order of the map, for tests and for hosts that
 * build topics in code. It copies the map, so a later change to the host's map
 * does not change the corpus. An empty id is a `RefusedDataError`.
 */
export class MemoryCorpus implements Corpus {
  readonly #documents: ReadonlyMap<string, Document>;

  constructor(documents: ReadonlyMap<string, Document>) {
    if (documents.has(''))
      throw new RefusedDataError(emptyId('a document id of the corpus'));
    this.#documents = new Map(documents);
  }

  get size(): number {
    return this.#documents.size;
  }

  has(id: string): boolean {
    return this.#documents.has(id);
  }

  get(id: string): Promise<Document | undefined> {
    return Promise.resolve(this.#documents.get(id));
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<
    [id: string, document: Document]
  > {
    yield* this.#documents;
  }
}
