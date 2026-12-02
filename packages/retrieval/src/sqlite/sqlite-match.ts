import type { SQLInputValue } from 'node:sqlite';

import type { Metadata } from '../passage.ts';
import type { KeywordQuery } from '../query-bundle.ts';
import {
  type Fts5Index,
  type SqliteKeywordIndex,
  indexOf,
} from './sqlite-keyword-index.ts';

/**
 * The hits of a match (Lucene: the documents that the Scorer of a Query
 * gives), as one SQLite relation with two columns: `"rowid"`, the key of the
 * passage that the keyword index joins on (ADR 0004), and `"score"`, higher
 * is better (ADR 0005). The rows are not ordered and not cut, and the filter
 * is not applied: the retriever does each (ADR 0028). The `?` placeholders
 * of `sql` take `parameters` in order. `'none'` when no row can match, so no
 * statement runs.
 */
export type SqliteHits =
  | {
      readonly sql: string;
      readonly parameters: readonly SQLInputValue[];
    }
  | 'none';

/**
 * Strategy (GoF): one way to match a keyword query in FTS5 and score the
 * passages it finds; `SqliteBM25Retriever` holds one, and filters, orders
 * and cuts its hits (ADR 0027, ADR 0028). Each follows Elasticsearch's
 * `match` query: `AndMatch` is its `operator: 'and'`, `OrMatch` its
 * `operator: 'or'`, and `CommonTermsMatch` its `cutoff_frequency` (ADR 0018).
 */
export interface SqliteMatch<M extends Metadata> {
  /** The keyword index that the match searches; a match of another engine has another index, so a retriever refuses it. */
  readonly index: SqliteKeywordIndex<M>;
  /** The passages of the index that match the query, with their scores. A trial that the match needs, such as the counts of `CommonTermsMatch`, runs first. */
  hits(query: KeywordQuery): SqliteHits;
}

/** A passage matches when it holds every term: the implicit operator of FTS5. */
export class AndMatch<M extends Metadata = Metadata> implements SqliteMatch<M> {
  readonly #index: Fts5Index<M>;

  readonly index: SqliteKeywordIndex<M>;

  constructor(index: SqliteKeywordIndex<M>) {
    this.index = index;
    this.#index = indexOf(index);
  }

  hits(query: KeywordQuery): SqliteHits {
    return bm25(this.#index, ftsPhrases(termsOf(query)).join(' AND '));
  }
}

/** A passage matches when it holds any term. */
export class OrMatch<M extends Metadata = Metadata> implements SqliteMatch<M> {
  readonly #index: Fts5Index<M>;

  readonly index: SqliteKeywordIndex<M>;

  constructor(index: SqliteKeywordIndex<M>) {
    this.index = index;
    this.#index = indexOf(index);
  }

  hits(query: KeywordQuery): SqliteHits {
    return bm25(this.#index, ftsPhrases(termsOf(query)).join(' OR '));
  }
}

/**
 * Common terms (Lucene `CommonTermsQuery`, Elasticsearch `cutoff_frequency`):
 * the terms in at most `cutoffFrequency` passages find the passages, and the terms in
 * more only add to the bm25 of those passages, as the FTS5 query
 * `(rare OR) AND (all OR)`; a query of only common terms runs as their AND.
 * A term that no passage holds is left out, since it can only empty an AND.
 * The count bounds the rows by construction, which SQLite needs: `node:sqlite`
 * runs a statement synchronously and cannot interrupt it (ADR 0018).
 */
export class CommonTermsMatch<
  M extends Metadata = Metadata,
> implements SqliteMatch<M> {
  readonly #index: Fts5Index<M>;
  readonly #cutoff: number;
  readonly index: SqliteKeywordIndex<M>;

  constructor(
    index: SqliteKeywordIndex<M>,
    options: {
      /**
       * A term in more passages than this only adds to the score of the
       * passages that rarer terms find, and a query of only such terms runs
       * as their AND. A count of passages (1 or more) or a share of the
       * passages (under 1).
       */
      readonly cutoffFrequency: number;
    },
  ) {
    this.index = index;
    this.#index = indexOf(index);
    this.#cutoff = cutoffOf(options.cutoffFrequency);
  }

  hits(query: KeywordQuery): SqliteHits {
    const { database, index } = this.#index;
    const cutoff =
      this.#cutoff >= 1
        ? this.#cutoff
        : this.#cutoff * passageCount(this.#index);
    // Whether a term is common is a trial of its own phrase, not a lookup
    // through a guessed tokenizer, and it reads at most cutoff + 1 rowids.
    const counted = database.prepare(
      `SELECT count(*) AS "n" FROM (SELECT 1 FROM ${index} WHERE ${index} MATCH ? LIMIT ?)`,
    );
    // No black-box test can see this LIMIT, so none catches its removal; the
    // 20,000/20,001 boundary test proves the bound is correct.
    const limit = Math.floor(cutoff) + 1;
    const counts = new Map<string, number>();
    const countOf = (phrase: string): number => {
      const known = counts.get(phrase);
      if (known !== undefined) return known;
      const n = Number(counted.get(phrase, limit)?.['n']);
      counts.set(phrase, n);
      return n;
    };
    const held = ftsPhrases(termsOf(query)).filter(
      (phrase) => countOf(phrase) > 0,
    );
    if (held.length === 0) return 'none';
    const rare = held.filter((phrase) => countOf(phrase) <= cutoff);
    if (rare.length === 0) {
      return bm25(this.#index, held.join(' AND '));
    }
    if (rare.length === held.length) {
      return bm25(this.#index, held.join(' OR '));
    }
    const match = `(${rare.join(' OR ')}) AND (${held.join(' OR ')})`;
    return bm25(this.#index, match);
  }
}

/** A cutoff the type cannot refuse: NaN, an infinity, zero or less. */
function cutoffOf(cutoffFrequency: number): number {
  if (Number.isFinite(cutoffFrequency) && cutoffFrequency > 0) {
    return cutoffFrequency;
  }
  throw new RangeError(
    `The cutoffFrequency of CommonTermsMatch is a positive finite number, not ${String(cutoffFrequency)}`,
  );
}

/**
 * The number of passages that the index holds, for a share cutoff. Each
 * retrieve with a share runs this `count(*)`, which reads the whole table on
 * external content.
 */
const passageCount = ({ database, index }: Fts5Index<Metadata>): number =>
  Number(database.prepare(`SELECT count(*) AS "n" FROM ${index}`).get()?.['n']);

/** The passages that the FTS5 query `match` finds, with `-bm25()` as their score. */
function bm25({ index }: Fts5Index<Metadata>, match: string): SqliteHits {
  if (match === '') return 'none';
  return {
    sql: `SELECT ${index}.rowid AS "rowid", -bm25(${index}) AS "score" FROM ${index} WHERE ${index} MATCH ?`,
    parameters: [match],
  };
}

/**
 * Each term as an FTS5 phrase, with a `"` in it doubled, so no term of the
 * query is FTS5 syntax: `-`, `:`, `*`, `NEAR` and `OR` stay words
 * (sqlite.org/fts5.html §3), as text2sql's `toFtsQuery` quotes them (#5410).
 */
const ftsPhrases = (terms: readonly string[]): string[] =>
  terms.map((term) => `"${term.replaceAll('"', '""')}"`);

/**
 * What FTS5 matches, each one phrase: a keyword whole, so its words match
 * side by side and in order (ADR 0018), or each white-space word of a text,
 * since FTS5 has no free-text parser and a phrase gives the word to the
 * tokenizer of the index.
 */
const termsOf = (query: KeywordQuery): readonly string[] =>
  query.kind === 'keywords'
    ? query.keywords
    : query.text.split(/\s+/).filter((word) => word !== '');
