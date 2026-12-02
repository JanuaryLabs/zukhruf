import type { SQLInputValue } from 'node:sqlite';

import { callTopK } from '../count.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import { type QueryType, keywordQueryOf } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { Retriever } from '../retriever.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import { where } from '../sql/where.ts';
import { dialect } from './dialect.ts';
import { passageRows } from './passage-rows.ts';
import { type Fts5Index, indexOf } from './sqlite-keyword-index.ts';
import type { SqliteMatch } from './sqlite-match.ts';

/**
 * Ranks the passages by FTS5 `bm25()` over the keyword index that elt writes:
 * an FTS5 table with the passages as its external content (ADR 0004). The
 * score is `-bm25()`, so a better match has a higher score (ADR 0005). It
 * checks the call, reads the keyword query of the bundle (ADR 0013) and
 * hands it to its match, a strategy over a `SqliteKeywordIndex` (ADR 0027),
 * which matches each keyword as one FTS5 phrase, or the words of `query`
 * when the bundle has none (ADR 0018). The match gives its hits; the
 * retriever filters them, orders them best first, a tie to the smaller id,
 * and cuts them to `topK` (ADR 0028). It gives the passages with the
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
  readonly #index: Fts5Index<M>;

  constructor(options: {
    /**
     * How the terms of the query match, over the keyword index that the
     * match holds: `AndMatch`, `OrMatch` or `CommonTermsMatch`.
     */
    readonly matching: SqliteMatch<M>;
  }) {
    this.#match = options.matching;
    this.#index = indexOf(options.matching.index);
  }

  async retrieve(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<
    RetrievalResult<StoredPassage<M>, ScoredPassage<StoredPassage<M>>>
  > {
    const topK = callTopK(options.topK);
    options.signal?.throwIfAborted();
    const hits = this.#match.hits(keywordQueryOf(query));
    if (hits === 'none') return { passages: [], failures: new Map() };
    const { database, passages, metadata } = this.#index;
    const parameters: SQLInputValue[] = [...hits.parameters];
    const filter = where(dialect, options.filter, parameters);
    parameters.push(topK);
    const statement = database.prepare(`
      SELECT h."score", p.*
      FROM (${hits.sql}) h JOIN ${passages} p ON p.rowid = h."rowid"
      WHERE ${filter}
      ORDER BY h."score" DESC, p."id"
      LIMIT ?`);
    return {
      passages: passageRows(statement, 1, parameters, metadata).map(
        ({ cells: [score], passage }) => ({
          passage,
          score: Number(score),
        }),
      ),
      failures: new Map(),
    };
  }
}
