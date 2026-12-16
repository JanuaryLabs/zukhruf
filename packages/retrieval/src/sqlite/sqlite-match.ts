import type { Metadata } from '../passage.ts';
import type { KeywordQuery } from '../query-bundle.ts';
import type { SqliteKeywordIndex } from './sqlite-keyword-index.ts';

/**
 * The passages that a match finds, as one FTS5 query (sqlite.org/fts5.html
 * section 3). The first `scored` phrases of `match`, in the order they
 * appear, add to the score; the phrases after them only restrict which
 * passages match. `weights` weights the columns of the FTS5 table, in the
 * order of its columns, as FTS5's `bm25(index, w1, w2, …)` does
 * (sqlite.org/fts5.html section 5.1.1): each time a column holds a phrase
 * counts as its weight in the term frequency of the phrase, and the length of
 * the passage stays the tokens of every column. A column with no weight
 * weighs 1, as in FTS5; each weight is a finite number of 0 or more. `'none'`
 * when no row can match, so no statement runs.
 */
export type SqliteHits =
  | {
      readonly match: string;
      readonly scored: number;
      readonly weights?: readonly number[];
    }
  | 'none';

/**
 * The trials a match may run before it gives its hits, in the unit that the
 * retriever's `topK` counts: passages, or the heads of its grouping (ADR
 * 0028), so a frequency means the same with and without a grouping.
 */
export interface SqliteCounts {
  /** How many units hold the FTS5 query `match`, counted up to `atMost`. */
  holding(match: string, atMost: number): number;
  /** How many units the passages of the index make. */
  total(): number;
}

/**
 * Strategy (GoF): one way to match a keyword query in FTS5. A match finds
 * passages and the retriever scores them (Lucene: a Query, and the
 * Similarity of the IndexSearcher); `SqliteBM25Retriever` holds one, and
 * scores, filters, orders and cuts its hits (ADR 0027, ADR 0028). Each
 * follows Elasticsearch's `match` query: `AndMatch` is its `operator: 'and'`,
 * `OrMatch` its `operator: 'or'`, and `CommonTermsMatch` its
 * `cutoff_frequency` (ADR 0018).
 */
export interface SqliteMatch<M extends Metadata> {
  /** The keyword index that the match searches; a match of another engine has another index, so a retriever refuses it. */
  readonly index: SqliteKeywordIndex<M>;
  /** The passages of the index that match the query, and the phrases that score them. A trial that the match needs, such as the counts of `CommonTermsMatch`, runs first, through `counts`. */
  hits(query: KeywordQuery, counts: SqliteCounts): SqliteHits;
}

/** A passage matches when it holds every term: the implicit operator of FTS5. Every phrase scores: `"a" AND "b"`, scored 2. */
export class AndMatch<M extends Metadata = Metadata> implements SqliteMatch<M> {
  readonly index: SqliteKeywordIndex<M>;

  constructor(index: SqliteKeywordIndex<M>) {
    this.index = index;
  }

  hits(query: KeywordQuery): SqliteHits {
    return joined(ftsPhrases(termsOf(query)), 'AND');
  }
}

/** A passage matches when it holds any term. Every phrase scores: `"a" OR "b"`, scored 2. */
export class OrMatch<M extends Metadata = Metadata> implements SqliteMatch<M> {
  readonly index: SqliteKeywordIndex<M>;

  constructor(index: SqliteKeywordIndex<M>) {
    this.index = index;
  }

  hits(query: KeywordQuery): SqliteHits {
    return joined(ftsPhrases(termsOf(query)), 'OR');
  }
}

/**
 * Common terms (Lucene `CommonTermsQuery`, Elasticsearch `cutoff_frequency`):
 * the terms in at most `cutoffFrequency` passages find the passages, and the terms in
 * more only add to the score of those passages, as the FTS5 query
 * `(held OR …) AND (rare OR …)`, scored by the held phrases, so each phrase
 * scores once, as `CommonTermsQuery` scores each term once; a query of only
 * common terms runs as their AND.
 * A term that no passage holds is left out, since it can only empty an AND.
 * The count bounds the rows by construction, which SQLite needs: `node:sqlite`
 * runs a statement synchronously and cannot interrupt it (ADR 0018). Under a
 * grouping the counts are of heads, the unit that `topK` counts (ADR 0028):
 * a term in more groups than `cutoffFrequency` is common, and a share is of
 * the heads of every passage; such a count reads every passage that holds
 * the term, since a group is known only once all of them are read.
 */
export class CommonTermsMatch<
  M extends Metadata = Metadata,
> implements SqliteMatch<M> {
  readonly #cutoff: number;
  readonly index: SqliteKeywordIndex<M>;

  constructor(
    index: SqliteKeywordIndex<M>,
    options: {
      /**
       * A term in more passages than this only adds to the score of the
       * passages that rarer terms find, and a query of only such terms runs
       * as their AND. A count of passages (1 or more) or a share of the
       * passages (under 1); of groups under a grouping.
       */
      readonly cutoffFrequency: number;
    },
  ) {
    this.index = index;
    this.#cutoff = cutoffOf(options.cutoffFrequency);
  }

  hits(query: KeywordQuery, counts: SqliteCounts): SqliteHits {
    const cutoff =
      this.#cutoff >= 1 ? this.#cutoff : this.#cutoff * counts.total();
    // Whether a term is common is a trial of its own phrase, not a lookup
    // through a guessed tokenizer, and it reads at most cutoff + 1 units.
    const limit = Math.floor(cutoff) + 1;
    const known = new Map<string, number>();
    const countOf = (phrase: string): number => {
      const count = known.get(phrase) ?? counts.holding(phrase, limit);
      known.set(phrase, count);
      return count;
    };
    const held = ftsPhrases(termsOf(query)).filter(
      (phrase) => countOf(phrase) > 0,
    );
    const rare = held.filter((phrase) => countOf(phrase) <= cutoff);
    if (rare.length === 0) return joined(held, 'AND');
    if (rare.length === held.length) return joined(held, 'OR');
    return {
      match: `(${held.join(' OR ')}) AND (${rare.join(' OR ')})`,
      scored: held.length,
    };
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

/** The phrases joined by one FTS5 operator, each of them scored. */
function joined(
  phrases: readonly string[],
  operator: 'AND' | 'OR',
): SqliteHits {
  if (phrases.length === 0) return 'none';
  return { match: phrases.join(` ${operator} `), scored: phrases.length };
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
