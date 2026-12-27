import { RefusedDataError } from '../refused-data-error.ts';
import type { Corpus } from './corpus.ts';
import { emptyId } from './empty-id.ts';

/**
 * The corpus and the queries of a collection, as a `Layout` reads them from a
 * folder that has no qrels yet (ir_datasets' `msmarco-passage/eval`).
 */
export type TopicsData<Q = string> = {
  readonly corpus: Corpus;
  readonly queries: ReadonlyMap<string, Q>;
};

/**
 * The corpus and the queries of a collection, with no grades yet: "topics", as
 * trectools and PyTerrier's `get_topics()` name them. A depth pool pools runs
 * from them before any judgment, as trectools' `make_pool(runs)` does. An
 * empty id of a query, or of a document of a host's own `Corpus`, is a
 * `RefusedDataError` (ranking ADR 0029).
 */
export class Topics<Q = string> {
  readonly corpus: Corpus;
  /**
   * Each query by its id: a string, or a record of the host's that its
   * layout's `QueryFormat` reads (ranking ADR 0019).
   */
  readonly queries: ReadonlyMap<string, Q>;
  /**
   * The queries are documents of the corpus under the same ids, so a scorer
   * of this collection leaves out a ranked document whose id is its query's
   * id (BEIR's and MTEB's `ignore_identical_ids`).
   */
  readonly ignoreIdenticalIds: boolean;

  constructor({
    corpus,
    queries,
    ignoreIdenticalIds,
  }: TopicsData<Q> & { readonly ignoreIdenticalIds: boolean }) {
    // BEIR's load() reads the first document of the corpus and the first query
    // (beir/datasets/data_loader.py:79, :89), so it fails on a folder with none
    // of the one or the other.
    if (corpus.size === 0)
      throw new RefusedDataError(
        'the corpus of a test collection holds one document or more, not none',
      );
    if (queries.size === 0)
      throw new RefusedDataError(
        'a test collection holds one query or more, not none',
      );
    // MemoryCorpus and the corpus of a layout hold no empty id, but a host may
    // give a Corpus of its own.
    if (corpus.has(''))
      throw new RefusedDataError(
        emptyId('a document id of the corpus of a test collection'),
      );
    if (queries.has(''))
      throw new RefusedDataError(emptyId('a query id of a test collection'));
    this.corpus = corpus;
    this.queries = new Map(queries);
    this.ignoreIdenticalIds = ignoreIdenticalIds;
  }
}
