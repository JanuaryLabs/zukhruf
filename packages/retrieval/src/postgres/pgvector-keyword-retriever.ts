import type { PostgresParameter } from '@zukhruf/sql/postgres';

import { callTopK } from '../count.ts';
import {
  type GroupKeys,
  type Grouping,
  type Head,
  type ItemOf,
  collapseCell,
  headsWithInnerHits,
} from '../grouping.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import { type QueryType, keywordQueryOf } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { Retriever } from '../retriever.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import { where } from '../sql/where.ts';
import type { UnavailableErrorClass } from '../unavailable-error.ts';
import { bind } from './bind.ts';
import { dialect } from './dialect.ts';
import { native, postgresGroupingSql, render } from './grouping-sql.ts';
import { passage, passageJson } from './passage-row.ts';
import { type TsvectorIndex, indexOf } from './postgres-keyword-index.ts';
import type { PostgresCounts, PostgresMatch } from './postgres-match.ts';
import { postgresUnavailable } from './postgres-unavailable.ts';

/**
 * Ranks the passages by Postgres full-text search over the keyword index
 * that elt writes: a `tsvector` column of the passages, `to_tsvector(configuration,
 * text)`, with a GIN index (ADR 0004). The score is higher for a better match
 * (ADR 0005). It checks the call, reads the keyword query of the bundle
 * (ADR 0013) and hands it to its match, a strategy over a
 * `PostgresKeywordIndex` (ADR 0027), which matches each keyword of
 * `keywords` as one `phraseto_tsquery`, or the lexemes of `query` in the
 * configuration when the bundle has none (ADR 0018). The match gives its
 * hits; the retriever filters them, groups them when it holds a grouping,
 * orders them best first, a tie to the smaller id in byte order, and cuts
 * them to `topK`, so under a grouping `topK` counts heads (ADR 0028). It
 * gives the passages with the metadata that the store of the index reads
 * (ADR 0015).
 */
export class PgvectorKeywordRetriever<
  // `in out M`: TypeScript cannot measure M through the filter's mapped keys,
  // and a class method checks its parameters both ways (ADR 0015).
  in out M extends Metadata = Metadata,
  G extends Grouping<StoredPassage<M>, 'additive', GroupKeys> | undefined =
    undefined,
> implements Retriever<
  QueryType,
  StoredPassage<M>,
  ItemOf<StoredPassage<M>, G>
> {
  readonly unavailable: readonly UnavailableErrorClass[] = postgresUnavailable;
  readonly #match: PostgresMatch<M>;
  readonly #index: TsvectorIndex<M>;
  readonly #grouping:
    Grouping<StoredPassage<M>, 'additive', GroupKeys> | undefined;

  constructor(options: {
    /**
     * How the words of the query match, over the keyword index that the
     * match holds: `AllWords` or `DropMostFrequent`.
     */
    readonly matching: PostgresMatch<M>;
    /**
     * Groups the hits into heads, such as a `FieldCollapse`, so `topK`
     * counts heads and each item carries the groups it stands for.
     * `ts_rank_cd` adds up, so `SumScore` is a group score it takes (ADR
     * 0028).
     */
    readonly grouping?: G;
  }) {
    this.#match = options.matching;
    this.#index = indexOf(options.matching.index);
    this.#grouping = options.grouping;
  }

  retrieve(
    query: QueryType,
    options?: RetrieveOptions<StoredPassage<M>>,
  ): Promise<RetrievalResult<StoredPassage<M>, ItemOf<StoredPassage<M>, G>>>;
  // The signature above gives the item of G: TypeScript cannot narrow a
  // conditional type on a generic, so the implementation gives either item.
  async retrieve(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<
    RetrievalResult<
      StoredPassage<M>,
      | ScoredPassage<StoredPassage<M>>
      | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
    >
  > {
    const topK = callTopK(options.topK);
    options.signal?.throwIfAborted();
    const grouping = this.#grouping;
    return grouping === undefined
      ? this.#scoredPassages(query, options, topK)
      : this.#groupedHeads(query, options, topK, grouping);
  }

  async #scoredPassages(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>>,
    topK: number,
  ): Promise<
    RetrievalResult<StoredPassage<M>, ScoredPassage<StoredPassage<M>>>
  > {
    const hits = await this.#match.hits(
      keywordQueryOf(query),
      options,
      this.#passageCounts(options),
    );
    if (hits === 'none') return { passages: [], failures: new Map() };
    const { queryable, passages, metadata } = this.#index;
    const parameters = [...hits.parameters];
    const row = passageJson(parameters, passages);
    const filter = where(dialect, options.filter, parameters);
    const limit = bind(parameters, topK);
    options.signal?.throwIfAborted();
    const rows = await queryable.query(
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

  async #groupedHeads(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>>,
    topK: number,
    grouping: Grouping<StoredPassage<M>, 'additive', GroupKeys>,
  ): Promise<
    RetrievalResult<
      StoredPassage<M>,
      Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
    >
  > {
    const hits = await this.#match.hits(
      keywordQueryOf(query),
      options,
      this.#headCounts(options, grouping),
    );
    if (hits === 'none') return { passages: [], failures: new Map() };
    const { queryable, passages, metadata } = this.#index;
    const parameters = [...hits.parameters];
    const row = passageJson(parameters, passages);
    const filter = where(dialect, options.filter, parameters);
    const sql = postgresGroupingSql(passages, 'additive');
    const filtered = sql.alias();
    const hitsOf = sql.sql`
        SELECT 0 AS "query", p."id" AS "id", h."score" AS "score"
        FROM (${native(hits.sql)}) h JOIN ${native(passages)} p ON p."id" = h."id"
        WHERE ${native(filter)}
      `;
    if (grouping.innerHits !== undefined) {
      const top = sql.alias();
      const text = render(
        sql.sql`
      WITH ${filtered} AS MATERIALIZED (${hitsOf}),
      ${top} AS MATERIALIZED (
        SELECT r.* FROM (${grouping.heads(sql.sql`SELECT * FROM ${filtered}`, sql)}) r
        ORDER BY r."score" DESC, r."id"::text COLLATE "C"
        LIMIT ${sql.bind(topK)}
      )
      SELECT x."query", x."score", x."collapse", x."innerHits", ${native(row)} AS "passage"
      FROM (${grouping.innerHits(sql.sql`SELECT * FROM ${filtered}`, sql.sql`SELECT * FROM ${top}`, sql)}) x JOIN ${native(passages)} p ON p."id" = x."id"
      ORDER BY x."score" DESC, p."id"::text COLLATE "C"`,
        parameters,
      );
      options.signal?.throwIfAborted();
      const rows = await queryable.query(
        text,
        parameters,
        options.signal === undefined ? {} : { signal: options.signal },
      );
      return {
        passages:
          headsWithInnerHits(
            1,
            rows.map((cells) => ({
              query: Number(cells['query']),
              passage: passage(cells['passage'], metadata),
              score: Number(cells['score']),
              collapse: cells['collapse'],
              innerHits: cells['innerHits'],
              extra: {},
            })),
          )[0] ?? [],
        failures: new Map(),
      };
    }
    const text = render(
      sql.sql`
      WITH ${filtered} AS MATERIALIZED (${hitsOf})
      SELECT r."score", r."collapse", ${native(row)} AS "passage"
      FROM (${grouping.heads(sql.sql`SELECT * FROM ${filtered}`, sql)}) r JOIN ${native(passages)} p ON p."id" = r."id"
      ORDER BY r."score" DESC, p."id"::text COLLATE "C"
      LIMIT ${sql.bind(topK)}`,
      parameters,
    );
    options.signal?.throwIfAborted();
    const rows = await queryable.query(
      text,
      parameters,
      options.signal === undefined ? {} : { signal: options.signal },
    );
    return {
      passages: rows.map((cells) => ({
        passage: passage(cells['passage'], metadata),
        score: Number(cells['score']),
        collapse: collapseCell(cells['collapse']),
      })),
      failures: new Map(),
    };
  }

  /**
   * The trials of a match without a grouping: passages that the call's
   * filter selects. The passages are a materialized CTE, which Postgres plans
   * to read in full, so it never trades the GIN index for a sequential scan
   * that it expects to stop early: on an AND of lexemes that it judges
   * common, or that it does not track, such a scan can read the whole table.
   * The `LIMIT` above the CTE stops the read at `atMost`.
   */
  #passageCounts(options: RetrieveOptions<StoredPassage<M>>): PostgresCounts {
    const { queryable, passages, column } = this.#index;
    return {
      holding: async (query, atMost) => {
        const parameters: PostgresParameter[] = [];
        const tsquery = bind(parameters, query);
        const filter = where(dialect, options.filter, parameters);
        const threshold = bind(parameters, atMost);
        options.signal?.throwIfAborted();
        const [row] = await queryable.query(
          `
      WITH "matched" AS MATERIALIZED (
        SELECT 1 FROM ${passages} p WHERE p.${column} @@ ${tsquery}::tsquery AND ${filter})
      SELECT count(*)::int AS "matched" FROM (SELECT 1 FROM "matched" LIMIT ${threshold}::int8) s`,
          parameters,
          options.signal === undefined ? {} : { signal: options.signal },
        );
        return Number(row?.['matched']);
      },
    };
  }

  /**
   * The trials of a match under a grouping: the heads of the passages that
   * the call's filter selects, the unit `topK` counts. A group is known only
   * once every passage of the query is read, so the count reads them all.
   */
  #headCounts(
    options: RetrieveOptions<StoredPassage<M>>,
    grouping: Grouping<StoredPassage<M>, 'additive', GroupKeys>,
  ): PostgresCounts {
    const { queryable, passages, column } = this.#index;
    return {
      holding: async (query, atMost) => {
        const parameters: PostgresParameter[] = [];
        const tsquery = bind(parameters, query);
        const filter = where(dialect, options.filter, parameters);
        const sql = postgresGroupingSql(passages, 'additive');
        const matched = sql.alias();
        const hits = sql.sql`SELECT * FROM ${matched}`;
        const text = render(
          sql.sql`
      WITH ${matched} AS MATERIALIZED (
        SELECT 0 AS "query", p."id" AS "id", 0::float8 AS "score"
        FROM ${native(passages)} p WHERE p.${native(column)} @@ ${native(tsquery)}::tsquery AND ${native(filter)})
      SELECT count(*)::int AS "matched" FROM (SELECT 1 FROM (${grouping.heads(hits, sql)}) h LIMIT ${sql.bind(atMost)}) s`,
          parameters,
        );
        options.signal?.throwIfAborted();
        const [row] = await queryable.query(
          text,
          parameters,
          options.signal === undefined ? {} : { signal: options.signal },
        );
        return Number(row?.['matched']);
      },
    };
  }
}
