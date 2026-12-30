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
import { binary } from './binary.ts';
import { bind } from './bind.ts';
import { dialect } from './dialect.ts';
import { native, render, sqlServerGroupingSql } from './grouping-sql.ts';
import { passage, passageJson } from './passage-row.ts';
import { type FullTextIndex, indexOf } from './sqlserver-keyword-index.ts';
import type { SqlServerMatch } from './sqlserver-match.ts';
import { sqlServerUnavailable } from './sqlserver-unavailable.ts';

/**
 * Ranks the passages by SQL Server full-text search over the keyword index
 * that elt writes: a full-text index on the `[text]` column of a base table
 * whose full-text key is the passage id (ADR 0004). The search is
 * `FREETEXTTABLE` or `CONTAINSTABLE`, and the score is its `RANK`, which is
 * higher for a better match (ADR 0005). It checks the call, reads the
 * keyword query of the bundle (ADR 0013) and hands it to its match, a
 * strategy over a `SqlServerKeywordIndex` (ADR 0027), which matches each
 * keyword of `keywords` as one phrase, or `query` when the bundle has none
 * (ADR 0018). The match gives its hits; the retriever filters them, groups
 * them when it holds a grouping, orders them best first, a tie to the
 * smaller id in binary order, and cuts them to `topK`, so under a grouping
 * `topK` counts heads (ADR 0028). It gives the passages with the metadata
 * that the store of the index reads (ADR 0015).
 */
export class SqlServerKeywordRetriever<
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
  readonly unavailable: readonly UnavailableErrorClass[] = sqlServerUnavailable;
  readonly #match: SqlServerMatch<M>;
  readonly #index: FullTextIndex<M>;
  readonly #grouping:
    Grouping<StoredPassage<M>, 'additive', GroupKeys> | undefined;

  constructor(options: {
    /**
     * How the words of the query match, over the keyword index that the
     * match holds: `FreeText`, `ContainsAll` or `ContainsAny`.
     */
    readonly matching: SqlServerMatch<M>;
    /**
     * Groups the hits into heads, such as a `FieldCollapse`, so `topK`
     * counts heads and each item carries the groups it stands for. `RANK`
     * adds up, so `SumScore` is a group score it takes (ADR 0028).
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
    // Under a filter the retriever drops hits after the join, so a cut
    // before it would give fewer than `topK` passages.
    const hits = await this.#match.hits(
      keywordQueryOf(query),
      options.filter === undefined ? { topK } : {},
    );
    if (hits === 'none') return { passages: [], failures: new Map() };
    const { queryable, passages, metadata } = this.#index;
    const parameters = { ...hits.parameters };
    const filter = where(dialect, options.filter, parameters);
    const limit = bind(parameters, topK);
    options.signal?.throwIfAborted();
    const rows = await queryable.query(
      `
      SELECT TOP (${limit}) h.[score], ${passageJson} AS [passage]
      FROM (${hits.sql}) h
      JOIN ${passages} p ON p.[id] = h.[id] ${binary}
      WHERE ${filter}
      ORDER BY h.[score] DESC, p.[id] ${binary}`,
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

  /**
   * The search under a grouping: every hit, since `top_n_by_rank` would cut
   * passages before they are grouped; the hits that the filter keeps are
   * grouped into heads, which are ordered best first, a tie to the smaller
   * id in binary order, and cut to `topK`, in one statement.
   */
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
    const hits = await this.#match.hits(keywordQueryOf(query), {});
    if (hits === 'none') return { passages: [], failures: new Map() };
    const { queryable, passages, metadata } = this.#index;
    const parameters = { ...hits.parameters };
    const filter = where(dialect, options.filter, parameters);
    const sql = sqlServerGroupingSql(passages, 'additive');
    const filtered = sql.sql`
      SELECT 0 AS "query", p.[id] AS "id", h.[score] AS "score"
      FROM (${native(hits.sql)}) h
      JOIN ${native(passages)} p ON p.[id] = h.[id] ${native(binary)}
      WHERE ${native(filter)}`;
    if (grouping.innerHits !== undefined) {
      const [matched, top] = [sql.alias(), sql.alias()];
      const text = render(
        sql.with(
          [
            [matched, filtered],
            [
              top,
              sql.sql`
        SELECT TOP (${sql.bind(topK)}) r.*
        FROM (${grouping.heads(sql.sql`SELECT * FROM ${matched}`, sql)}) r
        ORDER BY r.[score] DESC, r.[id] ${native(binary)}`,
            ],
          ],
          sql.sql`
      SELECT x.[query], x.[score], x.[collapse], x.[innerHits], ${native(passageJson)} AS [passage]
      FROM (${grouping.innerHits(sql.sql`SELECT * FROM ${matched}`, sql.sql`SELECT * FROM ${top}`, sql)}) x
      JOIN ${native(passages)} p ON p.[id] = x.[id] ${native(binary)}
      ORDER BY x.[score] DESC, p.[id] ${native(binary)}`,
        ),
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
      SELECT TOP (${sql.bind(topK)}) r.[score], r.[collapse], ${native(passageJson)} AS [passage]
      FROM (${grouping.heads(filtered, sql)}) r
      JOIN ${native(passages)} p ON p.[id] = r.[id] ${native(binary)}
      ORDER BY r.[score] DESC, p.[id] ${native(binary)}`,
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
}
