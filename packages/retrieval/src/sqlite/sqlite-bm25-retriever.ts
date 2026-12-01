import { callTopK } from '../count.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import { type QueryType, keywordQueryOf } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { Retriever } from '../retriever.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import type { SqliteMatch } from './sqlite-match.ts';

/**
 * Ranks the passages by FTS5 `bm25()` over the keyword index that elt writes:
 * an FTS5 table with the passages as its external content (ADR 0004). The
 * score is `-bm25()`, so a better match has a higher score (ADR 0005). It
 * checks the call, reads the keyword query of the bundle (ADR 0013) and
 * hands it to its match, a strategy over a `SqliteKeywordIndex` (ADR 0027),
 * which matches each keyword as one FTS5 phrase, or the words of `query`
 * when the bundle has none (ADR 0018). It gives the passages with the
 * metadata that the store of the index reads (ADR 0015).
 */
export class SqliteBM25Retriever<
  // `in out M`: TypeScript cannot measure M through the filter's mapped keys,
  // and a class method checks its parameters both ways (ADR 0015).
  in out M extends Metadata = Metadata,
> implements Retriever<
  QueryType,
  StoredPassage<M>,
  ScoredPassage<StoredPassage<M>>
> {
  readonly #match: SqliteMatch<M>;

  constructor(options: {
    /**
     * How the terms of the query match, over the keyword index that the
     * match holds: `AndMatch`, `OrMatch` or `CommonTermsMatch`.
     */
    readonly matching: SqliteMatch<M>;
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
