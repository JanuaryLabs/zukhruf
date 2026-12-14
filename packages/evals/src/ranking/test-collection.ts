import type { Qrels } from './qrels.ts';
import { Topics, type TopicsData, refuseOutside } from './topics.ts';

/**
 * The corpus, the queries and the qrels of one split, as a `Layout` reads
 * them from its files (MTEB's `RetrievalSplitData`).
 */
export type SplitData = TopicsData & { readonly qrels: Qrels };

/**
 * The corpus, the queries and the qrels of a retrieval eval: each query of
 * the collection is a query that the qrels judge, and each judged document is
 * a document of the corpus.
 */
export class TestCollection extends Topics {
  readonly qrels: Qrels;

  constructor({
    corpus,
    queries,
    qrels,
    ignoreIdenticalIds,
  }: SplitData & { readonly ignoreIdenticalIds: boolean }) {
    super({ corpus, queries, ignoreIdenticalIds });
    refuseOutside(this, qrels);
    for (const query of queries.keys())
      if (!qrels.queries.has(query))
        throw new RangeError(
          `The test collection holds the query "${query}", which its qrels do not judge`,
        );
    this.qrels = qrels;
  }
}
