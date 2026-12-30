import type { SQLInputValue, StatementSync } from 'node:sqlite';

import { callTopK } from '../count.ts';
import type {
  Fragment,
  GroupKeys,
  Grouping,
  Head,
  ItemOf,
} from '../grouping.ts';
import { collapseCell, headsWithInnerHits } from '../grouping.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import { type QueryType, keywordQueryOf } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { Retriever } from '../retriever.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import { where } from '../sql/where.ts';
import type { UnavailableErrorClass } from '../unavailable-error.ts';
import { dialect } from './dialect.ts';
import { native, render, sqliteGroupingSql } from './grouping-sql.ts';
import { passageRows } from './passage-rows.ts';
import {
  type Fts5Index,
  indexOf,
  withScoring,
} from './sqlite-keyword-index.ts';
import type { SqliteCounts, SqliteHits, SqliteMatch } from './sqlite-match.ts';

/**
 * Ranks the passages by BM25 over the keyword index that elt writes (ADR 0004),
 * as Lucene's BM25Similarity scores: for each phrase of the match,
 * idf * f / (f + k1 * (1 - b + b * D / avgdl)), with
 * idf = ln(1 + (N - n + 0.5) / (n + 0.5)), added over the phrases.
 * N is the rows of the index, n the rows that hold the phrase, f the times
 * the row holds it, each in a column of weight w counted as w (the weights of
 * the hits, 1 when they give none), D the tokens of the row, and avgdl the
 * tokens of the index divided by N. A higher score is better (ADR 0005), and a score is
 * never negative. The SQL function `retrieval_bm25`, which
 * `SqliteKeywordIndex` loads, computes it. It checks the call, reads the
 * keyword query of the bundle (ADR 0013) and hands it to its match, a
 * strategy over a `SqliteKeywordIndex` (ADR 0027), which matches each keyword
 * as one FTS5 phrase, or the words of `query` when the bundle has none
 * (ADR 0018). The match gives its hits; the retriever filters them, groups them when it holds a grouping, orders them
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
  readonly unavailable: readonly UnavailableErrorClass[] = [];
  readonly #match: SqliteMatch<M>;
  readonly #index: Fts5Index<M>;
  readonly #grouping:
    Grouping<StoredPassage<M>, 'additive', GroupKeys> | undefined;
  readonly #k1: number;
  readonly #b: number;

  constructor(options: {
    /**
     * How the terms of the query match, over the keyword index that the
     * match holds: `AndMatch`, `OrMatch` or `CommonTermsMatch`.
     */
    readonly matching: SqliteMatch<M>;
    /**
     * Groups the hits into heads, such as a `FieldCollapse`, so `topK`
     * counts heads and each item carries the groups it stands for. BM25
     * adds up, so `SumScore` is a group score it takes (ADR 0028).
     */
    readonly grouping?: G;
    /**
     * How fast the score of a term stops growing with its count in a passage
     * (Lucene BM25Similarity `k1`). A finite number, 0 or more; 0 scores
     * only whether the passage holds the term. Default 1.2.
     */
    readonly k1?: number;
    /**
     * How much the length of a passage lowers its score (Lucene
     * BM25Similarity `b`). From 0 (no length normalization) to 1 (full).
     * Default 0.75.
     */
    readonly b?: number;
  }) {
    this.#match = options.matching;
    this.#index = indexOf(options.matching.index);
    this.#grouping = options.grouping;
    const { k1 = 1.2, b = 0.75 } = options;
    // NaN, an infinity and a number out of range, which the type cannot refuse.
    if (!(Number.isFinite(k1) && k1 >= 0))
      throw new RangeError(
        `The k1 of SqliteBM25Retriever is a finite number of 0 or more, not ${String(k1)}`,
      );
    if (!(b >= 0 && b <= 1))
      throw new RangeError(
        `The b of SqliteBM25Retriever is a number from 0 to 1, not ${String(b)}`,
      );
    this.#k1 = k1;
    this.#b = b;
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
    const scored = this.#scored(hits);
    const parameters: SQLInputValue[] = [...scored.parameters];
    const filter = where(dialect, options.filter, parameters);
    parameters.push(topK);
    const rows = withScoring(database, () =>
      passageRows(
        database.prepare(`
      SELECT h."score", p.*
      FROM (${scored.sql}) h JOIN ${passages} p ON p.rowid = h."rowid"
      WHERE ${filter}
      ORDER BY h."score" DESC, p."id"
      LIMIT ?`),
        1,
        parameters,
        metadata,
      ),
    );
    return {
      passages: rows.map(({ cells: [score], passage }) => ({
        passage,
        score: Number(score),
      })),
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
    const sql = sqliteGroupingSql(passages, 'additive');
    const filterParameters: SQLInputValue[] = [];
    const filter = where(dialect, options.filter, filterParameters);
    const filtered = sql.alias();
    const scored = this.#scored(hits);
    const hitsOf = sql.sql`
        SELECT 0 AS "query", p."id" AS "id", h."score" AS "score"
        FROM (${native(scored.sql, scored.parameters)}) h JOIN ${native(passages)} p ON p.rowid = h."rowid"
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
      const rows = withScoring(database, () =>
        passageRows(database.prepare(text), 4, parameters, metadata),
      );
      return {
        passages:
          headsWithInnerHits(
            1,
            rows.map(
              ({ cells: [query, score, collapse, innerHits], passage }) => ({
                query: Number(query),
                passage,
                score: Number(score),
                collapse,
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
    const rows = withScoring(database, () =>
      passageRows(database.prepare(text), 2, parameters, metadata),
    );
    return {
      passages: rows.map(({ cells: [score, collapse], passage }) => ({
        passage,
        score: Number(score),
        collapse: collapseCell(collapse),
      })),
      failures: new Map(),
    };
  }

  /**
   * The relation of the hits, `"rowid"` and `"score"`: the passages that
   * the FTS5 query of the match finds, each scored by its first `scored`
   * phrases, with the column weights of the hits. The rows are not ordered
   * and not cut, and the filter is not applied: the retriever does each (ADR
   * 0028). A host match can give any number as `scored` and as a weight, so
   * a `scored` that is not a whole number of 1 or more, or a weight that is
   * not a finite number of 0 or more, is a RangeError before any statement
   * runs. More weights than the index has columns is an error of the
   * statement, since only FTS5 knows its columns.
   */
  #scored(hits: Exclude<SqliteHits, 'none'>): {
    readonly sql: string;
    readonly parameters: readonly SQLInputValue[];
  } {
    if (!(Number.isInteger(hits.scored) && hits.scored >= 1))
      throw new RangeError(
        `The scored of the hits of a SqliteMatch is a whole number of 1 or more, not ${String(hits.scored)}`,
      );
    const { weights = [] } = hits;
    for (const weight of weights)
      if (!(Number.isFinite(weight) && weight >= 0))
        throw new RangeError(
          `Each weight of the hits of a SqliteMatch is a finite number of 0 or more, not ${String(weight)}`,
        );
    const { index } = this.#index;
    return {
      sql: `SELECT ${index}.rowid AS "rowid", retrieval_bm25(${index}, ?, ?, ?${', ?'.repeat(weights.length)}) AS "score" FROM ${index} WHERE ${index} MATCH ?`,
      parameters: [this.#k1, this.#b, hits.scored, ...weights, hits.match],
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
      const sql = sqliteGroupingSql(passages, 'additive');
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
            `SELECT 0 AS "query", p."id" AS "id", 0 AS "score" FROM ${index} JOIN ${passages} p ON p.rowid = ${index}.rowid WHERE ${index} MATCH ?`,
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
