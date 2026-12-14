import type { Qrels } from './qrels.ts';

export type Document = {
  readonly title: string | undefined;
  readonly text: string;
};

/**
 * The corpus and the queries of a collection, as a `Layout` reads them from a
 * folder that has no qrels yet (ir_datasets' `msmarco-passage/eval`).
 */
export type TopicsData = {
  readonly corpus: ReadonlyMap<string, Document>;
  readonly queries: ReadonlyMap<string, string>;
};

/**
 * The corpus and the queries of a collection, with no grades yet: "topics", as
 * trectools and PyTerrier's `get_topics()` name them. A depth pool pools runs
 * from them before any judgment, as trectools' `make_pool(runs)` does.
 */
export class Topics {
  readonly corpus: ReadonlyMap<string, Document>;
  readonly queries: ReadonlyMap<string, string>;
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
  }: TopicsData & { readonly ignoreIdenticalIds: boolean }) {
    // BEIR's load() reads the first document of the corpus
    // (beir/datasets/data_loader.py:79), so it fails on a folder with none.
    if (corpus.size === 0)
      throw new RangeError(
        'The corpus of a test collection holds one document or more, not none',
      );
    this.corpus = new Map(corpus);
    this.queries = new Map(queries);
    this.ignoreIdenticalIds = ignoreIdenticalIds;
  }
}

/**
 * Refuses qrels that judge a query the topics lack, or a document their
 * corpus lacks, with a RangeError: a grade of such a pair would be read by no
 * scorer and no pool.
 */
export function refuseOutside(topics: Topics, qrels: Qrels): void {
  for (const query of qrels.queries)
    if (!topics.queries.has(query))
      throw new RangeError(
        `The qrels of the test collection judge the query "${query}", which its queries lack`,
      );
  for (const query of qrels.queries)
    for (const document of qrels.case(query).expected.keys())
      if (!topics.corpus.has(document))
        throw new RangeError(
          `The qrels of the test collection judge the document "${document}" for the query "${query}", which its corpus lacks`,
        );
}
