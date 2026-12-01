import { callTopK } from '../count.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import { type QueryType, keywordQueryOf } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { Retriever } from '../retriever.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import type { SqlServerMatch } from './sqlserver-match.ts';

/**
 * Ranks the passages by SQL Server full-text search over the keyword index
 * that elt writes: a full-text index on the `[text]` column of a base table
 * whose full-text key is the passage id (ADR 0004). The search is
 * `FREETEXTTABLE` or `CONTAINSTABLE`, and the score is its `RANK`, which is
 * higher for a better match (ADR 0005). It checks the call, reads the
 * keyword query of the bundle (ADR 0013) and hands it to its match, a
 * strategy over a `SqlServerKeywordIndex` (ADR 0027), which matches each
 * keyword of `keywords` as one phrase, or `query` when the bundle has none
 * (ADR 0018). It gives the passages with the metadata that the store of the
 * index reads (ADR 0015).
 */
export class SqlServerKeywordRetriever<
  // `in out M`: TypeScript cannot measure M through the filter's mapped keys,
  // and a class method checks its parameters both ways (ADR 0015).
  in out M extends Metadata = Metadata,
> implements Retriever<
  QueryType,
  StoredPassage<M>,
  ScoredPassage<StoredPassage<M>>
> {
  readonly #match: SqlServerMatch<M>;

  constructor(options: {
    /**
     * How the words of the query match, over the keyword index that the
     * match holds: `FreeText`, `ContainsAll` or `ContainsAny`.
     */
    readonly matching: SqlServerMatch<M>;
  }) {
    this.#match = options.matching;
  }

  async retrieve(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<
    RetrievalResult<StoredPassage<M>, ScoredPassage<StoredPassage<M>>>
  > {
    const checked = { ...options, topK: callTopK(options.topK) };
    options.signal?.throwIfAborted();
    return this.#match.retrieve(keywordQueryOf(query), checked);
  }
}
