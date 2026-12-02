import { callTopK } from '../count.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import { type QueryType, keywordQueryOf } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { Retriever } from '../retriever.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import { where } from '../sql/where.ts';
import { bind } from './bind.ts';
import { dialect } from './dialect.ts';
import { passage, passageJson } from './passage-row.ts';
import { type TsvectorIndex, indexOf } from './postgres-keyword-index.ts';
import type { PostgresMatch } from './postgres-match.ts';

/**
 * Ranks the passages by Postgres full-text search over the keyword index
 * that elt writes: a `tsvector` column of the passages, `to_tsvector(configuration,
 * text)`, with a GIN index (ADR 0004). The score is higher for a better match
 * (ADR 0005). It checks the call, reads the keyword query of the bundle
 * (ADR 0013) and hands it to its match, a strategy over a
 * `PostgresKeywordIndex` (ADR 0027), which matches each keyword of
 * `keywords` as one `phraseto_tsquery`, or the lexemes of `query` in the
 * configuration when the bundle has none (ADR 0018). The match gives its
 * hits; the retriever filters them, orders them best first, a tie to the
 * smaller id in byte order, and cuts them to `topK` (ADR 0028). It gives the
 * passages with the metadata that the store of the index reads (ADR 0015).
 */
export class PgvectorKeywordRetriever<
  // `in out M`: TypeScript cannot measure M through the filter's mapped keys,
  // and a class method checks its parameters both ways (ADR 0015).
  in out M extends Metadata = Metadata,
> implements Retriever<
  QueryType,
  StoredPassage<M>,
  ScoredPassage<StoredPassage<M>>
> {
  readonly #match: PostgresMatch<M>;
  readonly #index: TsvectorIndex<M>;

  constructor(options: {
    /**
     * How the words of the query match, over the keyword index that the
     * match holds: `AllWords` or `DropMostFrequent`.
     */
    readonly matching: PostgresMatch<M>;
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
    const hits = await this.#match.hits(keywordQueryOf(query), options);
    if (hits === 'none') return { passages: [], failures: new Map() };
    const { session, passages, metadata } = this.#index;
    const parameters = [...hits.parameters];
    const row = passageJson(parameters, passages);
    const filter = where(dialect, options.filter, parameters);
    const limit = bind(parameters, topK);
    options.signal?.throwIfAborted();
    const rows = await session.query(
      `
      SELECT h."score", ${row} AS "passage"
      FROM (${hits.sql}) h JOIN ${passages} p ON p."id" = h."id"
      WHERE ${filter}
      ORDER BY h."score" DESC, p."id"::text COLLATE "C"
      LIMIT ${limit}`,
      parameters,
      options.signal === undefined ? {} : { signal: options.signal },
    );
    return {
      passages: rows.map((cells) => ({
        passage: passage(cells['passage'], metadata),
        score: Number(cells['score']),
      })),
      failures: new Map(),
    };
  }
}
