import { RefusedDataError } from '../refused-data-error.ts';
import type { Qrels } from './qrels.ts';
import { Topics, type TopicsData } from './topics.ts';

/**
 * The corpus, the queries and the qrels of one split, as a `Layout` reads
 * them from its files (MTEB's `RetrievalSplitData`).
 */
export type SplitData<Q = string> = TopicsData<Q> & { readonly qrels: Qrels };

/**
 * Topics and the qrels made so far, which judge one query of the topics or
 * more and may leave others unjudged, as ir_datasets' `msmarco-passage/dev`
 * holds qrels for a subset of its queries. A depth pool keeps these grades,
 * as TREC keeps the judgments of earlier rounds when it pools again. Each
 * judged query is a query of the topics, and each judged document is a
 * document of the corpus.
 */
export class TopicsWithQrels<Q = string> extends Topics<Q> {
  readonly qrels: Qrels;

  constructor({
    corpus,
    queries,
    qrels,
    ignoreIdenticalIds,
  }: SplitData<Q> & { readonly ignoreIdenticalIds: boolean }) {
    super({ corpus, queries, ignoreIdenticalIds });
    // A grade of such a pair would be read by no scorer and no pool.
    for (const query of qrels.queries)
      if (!this.queries.has(query))
        throw new RefusedDataError(
          `The qrels of the test collection judge the query "${query}", which its queries lack`,
        );
    for (const query of qrels.queries)
      for (const document of qrels.case(query).expected.keys())
        if (!this.corpus.has(document))
          throw new RefusedDataError(
            `The qrels of the test collection judge the document "${document}" for the query "${query}", which its corpus lacks`,
          );
    this.qrels = qrels;
  }
}
