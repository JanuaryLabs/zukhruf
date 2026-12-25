import { RefusedDataError } from '../refused-data-error.ts';
import { type SplitData, TopicsWithQrels } from './topics-with-qrels.ts';

/**
 * The corpus, the queries and the qrels of a retrieval eval: topics with
 * qrels that judge each query of the collection.
 */
export class TestCollection<Q = string> extends TopicsWithQrels<Q> {
  constructor({
    corpus,
    queries,
    qrels,
    ignoreIdenticalIds,
  }: SplitData<Q> & { readonly ignoreIdenticalIds: boolean }) {
    super({ corpus, queries, qrels, ignoreIdenticalIds });
    for (const query of queries.keys())
      if (!qrels.queries.has(query))
        throw new RefusedDataError(
          `The test collection holds the query "${query}", which its qrels do not judge`,
        );
  }
}
