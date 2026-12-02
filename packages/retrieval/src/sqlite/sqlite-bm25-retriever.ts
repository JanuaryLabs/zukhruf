import type { SQLInputValue, StatementSync } from 'node:sqlite';

import { callTopK } from '../count.ts';
import type {
  Fragment,
  GroupKeys,
  Grouping,
  Head,
  ItemOf,
} from '../grouping.ts';
import { headsWithInnerHits } from '../grouping.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import { type QueryType, keywordQueryOf } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { Retriever } from '../retriever.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import { where } from '../sql/where.ts';
import { dialect } from './dialect.ts';
import { native, render, sqliteGroupingSql } from './grouping-sql.ts';
import { passageRows } from './passage-rows.ts';
import { type Fts5Index, indexOf } from './sqlite-keyword-index.ts';
import type { SqliteCounts, SqliteMatch } from './sqlite-match.ts';

/**
 * Ranks the passages by FTS5 `bm25()` over the keyword index that elt writes:
 * an FTS5 table with the passages as its external content (ADR 0004). The
 * score is `-bm25()`, so a better match has a higher score (ADR 0005). It
 * checks the call, reads the keyword query of the bundle (ADR 0013) and
 * hands it to its match, a strategy over a `SqliteKeywordIndex` (ADR 0027),
 * which matches each keyword as one FTS5 phrase, or the words of `query`
 * when the bundle has none (ADR 0018). The match gives its hits; the
 * retriever filters them, groups them when it holds a grouping, orders them
 * best first, a tie to the smaller id, and cuts them to `topK`, so under a
 * grouping `topK` counts heads (ADR 0028). It gives the passages with the
 * metadata that the store of the index reads (ADR 0015).
 */
export class SqliteBM25Retriever<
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
  readonly #match: SqliteMatch<M>;
  readonly #index: Fts5Index<M>;
  readonly #grouping:
    Grouping<StoredPassage<M>, 'additive', GroupKeys> | undefined;

  constructor(options: {
    /**
     * How the terms of the query match, over the keyword index that the
     * match holds: `AndMatch`, `OrMatch` or `CommonTermsMatch`.
     */
    readonly matching: SqliteMatch<M>;
    /**
     * Groups the hits into heads, such as a `FieldCollapse`, so `topK`
     * counts heads and each item carries the groups it stands for. bm25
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

  #scoredPassages(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>>,
    topK: number,
  ): RetrievalResult<StoredPassage<M>, ScoredPassage<StoredPassage<M>>> {
    const hits = this.#match.hits(keywordQueryOf(query), this.#passageCounts());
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
        ({ cells: [score], passage }) => ({ passage, score: Number(score) }),
      ),
      failures: new Map(),
    };
  }

  #groupedHeads(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>>,
    topK: number,
    grouping: Grouping<StoredPassage<M>, 'additive', GroupKeys>,
  ): RetrievalResult<
    StoredPassage<M>,
    Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
  > {
    const hits = this.#match.hits(
      keywordQueryOf(query),
      this.#headCounts(grouping),
    );
    if (hits === 'none') return { passages: [], failures: new Map() };
    const { database, passages, metadata } = this.#index;
    const sql = sqliteGroupingSql<M, 'additive'>(passages);
    const filterParameters: SQLInputValue[] = [];
    const filter = where(dialect, options.filter, filterParameters);
    const filtered = sql.alias();
    const hitsOf = sql.sql`
        SELECT 0 AS "query", p."id" AS "id", h."score" AS "score"
        FROM (${native(hits.sql, hits.parameters)}) h JOIN ${native(passages)} p ON p.rowid = h."rowid"
        WHERE ${native(filter, filterParameters)}
      `;
    if (grouping.innerHits !== undefined) {
      const top = sql.alias();
      const { text, parameters } = render(sql.sql`
      WITH ${filtered} AS MATERIALIZED (${hitsOf}),
      ${top} AS MATERIALIZED (
        SELECT r.* FROM (${grouping.heads(sql.sql`SELECT * FROM ${filtered}`, sql)}) r
        ORDER BY r."score" DESC, r."id"
        LIMIT ${sql.bind(topK)}
      )
      SELECT x."query", x."score", x."collapse", x."innerHits", p.*
      FROM (${grouping.innerHits(sql.sql`SELECT * FROM ${filtered}`, sql.sql`SELECT * FROM ${top}`, sql)}) x JOIN ${native(passages)} p ON p."id" = x."id"
      ORDER BY x."score" DESC, p."id"`);
      const rows = passageRows(database.prepare(text), 4, parameters, metadata);
      return {
        passages:
          headsWithInnerHits(
            1,
            rows.map(
              ({ cells: [query, score, collapse, innerHits], passage }) => ({
                query: Number(query),
                passage,
                score: Number(score),
                collapse: JSON.parse(String(collapse)),
                innerHits,
                extra: {},
              }),
            ),
          )[0] ?? [],
        failures: new Map(),
      };
    }
    const { text, parameters } = render(sql.sql`
      WITH ${filtered} AS MATERIALIZED (${hitsOf})
      SELECT r."score", r."collapse", p.*
      FROM (${grouping.heads(sql.sql`SELECT * FROM ${filtered}`, sql)}) r JOIN ${native(passages)} p ON p."id" = r."id"
      ORDER BY r."score" DESC, p."id"
      LIMIT ${sql.bind(topK)}`);
    return {
      passages: passageRows(
        database.prepare(text),
        2,
        parameters,
        metadata,
      ).map(({ cells: [score, collapse], passage }) => ({
        passage,
        score: Number(score),
        collapse: JSON.parse(String(collapse)),
      })),
      failures: new Map(),
    };
  }

  /** The trials of a match without a grouping: passages of the index. */
  #passageCounts(): SqliteCounts {
    const { database, index } = this.#index;
    // No black-box test can see this LIMIT, so none catches its removal; the
    // 20,000/20,001 boundary test proves the bound is correct.
    let holding: StatementSync | undefined;
    return {
      holding: (match, atMost) => {
        holding ??= database.prepare(
          `SELECT count(*) AS "n" FROM (SELECT 1 FROM ${index} WHERE ${index} MATCH ? LIMIT ?)`,
        );
        return Number(holding.get(match, atMost)?.['n']);
      },
      // Each retrieve with a share runs this `count(*)`, which reads the
      // whole table on external content.
      total: () =>
        Number(
          database.prepare(`SELECT count(*) AS "n" FROM ${index}`).get()?.['n'],
        ),
    };
  }

  /** The trials of a match under a grouping: its heads, the unit `topK` counts. */
  #headCounts(
    grouping: Grouping<StoredPassage<M>, 'additive', GroupKeys>,
  ): SqliteCounts {
    const { database, index, passages } = this.#index;
    const count = (hits: Fragment, atMost: Fragment | undefined): number => {
      const sql = sqliteGroupingSql<M, 'additive'>(passages);
      const all = sql.alias();
      const { text, parameters } = render(sql.sql`
        WITH ${all} AS MATERIALIZED (${hits})
        SELECT count(*) AS "n" FROM (SELECT 1 FROM (${grouping.heads(sql.sql`SELECT * FROM ${all}`, sql)})${atMost === undefined ? sql.sql`` : sql.sql` LIMIT ${atMost}`})`);
      return Number(database.prepare(text).get(...parameters)?.['n']);
    };
    return {
      holding: (match, atMost) =>
        count(
          native(
            `SELECT 0 AS "query", p."id" AS "id", -bm25(${index}) AS "score" FROM ${index} JOIN ${passages} p ON p.rowid = ${index}.rowid WHERE ${index} MATCH ?`,
            [match],
          ),
          native('?', [atMost]),
        ),
      total: () =>
        count(
          native(
            `SELECT 0 AS "query", p."id" AS "id", 0 AS "score" FROM ${passages} p`,
          ),
          undefined,
        ),
    };
  }
}
