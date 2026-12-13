import type { Qrels } from './qrels.ts';

type Document = { readonly title: string | undefined; readonly text: string };

/**
 * The corpus, the queries and the qrels of one split, as a `Layout` reads
 * them from its files (MTEB's `RetrievalSplitData`).
 */
export type SplitData = {
  readonly corpus: ReadonlyMap<string, Document>;
  readonly queries: ReadonlyMap<string, string>;
  readonly qrels: Qrels;
};

/**
 * The corpus, the queries and the qrels of a retrieval eval: each query of
 * the collection is a query that the qrels judge, and each judged document is
 * a document of the corpus.
 */
export class TestCollection {
  readonly corpus: ReadonlyMap<string, Document>;
  readonly queries: ReadonlyMap<string, string>;
  readonly qrels: Qrels;
  /**
   * The queries are documents of the corpus under the same ids, so a scorer
   * of this collection leaves out a ranked document whose id is its query's
   * id (BEIR's and MTEB's `ignore_identical_ids`).
   */
  readonly ignoreIdenticalIds: boolean;

  constructor({
    corpus,
    queries,
    qrels,
    ignoreIdenticalIds,
  }: SplitData & { readonly ignoreIdenticalIds: boolean }) {
    // BEIR's load() reads the first document of the corpus
    // (beir/datasets/data_loader.py:79), so it fails on a folder with none.
    if (corpus.size === 0)
      throw new RangeError(
        'The corpus of a test collection holds one document or more, not none',
      );
    for (const query of qrels.queries)
      if (!queries.has(query))
        throw new RangeError(
          `The qrels of the test collection judge the query "${query}", which its queries lack`,
        );
    for (const query of queries.keys())
      if (!qrels.queries.has(query))
        throw new RangeError(
          `The test collection holds the query "${query}", which its qrels do not judge`,
        );
    for (const query of qrels.queries)
      for (const document of qrels.case(query).expected.keys())
        if (!corpus.has(document))
          throw new RangeError(
            `The qrels of the test collection judge the document "${document}" for the query "${query}", which its corpus lacks`,
          );
    this.corpus = new Map(corpus);
    this.queries = new Map(queries);
    this.qrels = qrels;
    this.ignoreIdenticalIds = ignoreIdenticalIds;
  }
}
