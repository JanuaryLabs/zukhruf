import { type SplitData, TopicsWithQrels } from './topics-with-qrels.ts';

/**
 * The corpus, the queries and the qrels of a retrieval eval: topics with
 * qrels that judge each query of the collection.
 */
export class TestCollection extends TopicsWithQrels {
  constructor({
    corpus,
    queries,
    qrels,
    ignoreIdenticalIds,
  }: SplitData & { readonly ignoreIdenticalIds: boolean }) {
    super({ corpus, queries, qrels, ignoreIdenticalIds });
    for (const query of queries.keys())
      if (!qrels.queries.has(query))
        throw new RangeError(
          `The test collection holds the query "${query}", which its qrels do not judge`,
        );
  }
}
