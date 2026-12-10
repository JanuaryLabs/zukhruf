import type {
  SqlServerParameter,
  SqlServerParameters,
} from '@zukhruf/sql/sqlserver';

import type { Metadata } from '../passage.ts';
import type { KeywordQuery } from '../query-bundle.ts';
import { bind } from './bind.ts';
import {
  type FullTextIndex,
  type SqlServerKeywordIndex,
  indexOf,
} from './sqlserver-keyword-index.ts';

/**
 * The hits of a match (Lucene: the documents that the Scorer of a Query
 * gives), as one SQL Server relation with two columns: `[id]`, the full-text
 * key of the passage, which is its id (ADR 0004), and `[score]`, the `RANK`
 * of the table function, higher is better (ADR 0005). The rows are not
 * ordered and not cut to the call's `topK`, and the filter is not applied:
 * the retriever does each and joins the passages on the id (ADR 0028). The
 * named placeholders of `sql` take `parameters`, `@p0` first, so the
 * retriever names its own after them. `'none'` when no row can match, so no
 * statement runs.
 */
export type SqlServerHits =
  | {
      readonly sql: string;
      readonly parameters: SqlServerParameters;
    }
  | 'none';

/**
 * Strategy (GoF): one way to match a keyword query in SQL Server full-text
 * search and score the passages it finds; `SqlServerKeywordRetriever` holds
 * one, and filters, orders and cuts its hits (ADR 0027, ADR 0028). Each
 * follows Microsoft's T-SQL: `FreeText` is the natural-language
 * `FREETEXTTABLE`, and `ContainsAll` and `ContainsAny` are the `CONTAINS`
 * predicate with its Boolean `AND` and `OR` (ADR 0018).
 */
export interface SqlServerMatch<M extends Metadata> {
  /** The keyword index that the match searches; a match of another engine has another index, so a retriever refuses it. */
  readonly index: SqlServerKeywordIndex<M>;
  /** The passages of the index that match the query, with their scores. */
  hits(
    query: KeywordQuery,
    options: {
      /**
       * The hits may stop at the best `topK` by score (Lucene
       * `ScoreMode.TOP_SCORES`). The retriever gives it only when it keeps
       * each hit that it joins to a passage, so when the call has no filter,
       * and when it holds no grouping, which reads every hit (ADR 0028);
       * without it the hits are every match.
       */
      readonly topK?: number;
    },
  ): Promise<SqlServerHits>;
}

/** A passage matches when it holds every phrase: they join with `AND`. */
export class ContainsAll<
  M extends Metadata = Metadata,
> implements SqlServerMatch<M> {
  readonly #index: FullTextIndex<M>;

  readonly index: SqlServerKeywordIndex<M>;

  constructor(index: SqlServerKeywordIndex<M>) {
    this.index = index;
    this.#index = indexOf(index);
  }

  async hits(query: KeywordQuery): Promise<SqlServerHits> {
    return containsTable(this.#index, query, 'AND');
  }
}

/** A passage matches when it holds any phrase: they join with `OR`. */
export class ContainsAny<
  M extends Metadata = Metadata,
> implements SqlServerMatch<M> {
  readonly #index: FullTextIndex<M>;

  readonly index: SqlServerKeywordIndex<M>;

  constructor(index: SqlServerKeywordIndex<M>) {
    this.index = index;
    this.#index = indexOf(index);
  }

  async hits(query: KeywordQuery): Promise<SqlServerHits> {
    return containsTable(this.#index, query, 'OR');
  }
}

/**
 * SQL Server's natural-language form: a text goes whole to `FREETEXTTABLE`,
 * whose word breaker reads it, adds the inflections of its words, ORs them
 * and ranks with Okapi BM25, so CONTAINS syntax in it is text. FREETEXT has
 * no phrase, so each keyword is a `FORMSOF(INFLECTIONAL, "…")` phrase of an
 * `ISABOUT` in `CONTAINSTABLE`, which a passage that holds any keyword
 * matches. When the retriever gives `topK` and the passages are the table
 * of the index, `top_n_by_rank` is that `topK`, so the engine stops ranking
 * there; with no `topK`, as under a filter, or passages that are another
 * relation such as a view, it is left out, because it cuts before the join
 * and the filter and would give fewer than `topK` passages (ADR 0018).
 */
export class FreeText<
  M extends Metadata = Metadata,
> implements SqlServerMatch<M> {
  readonly #index: FullTextIndex<M>;

  readonly index: SqlServerKeywordIndex<M>;

  constructor(index: SqlServerKeywordIndex<M>) {
    this.index = index;
    this.#index = indexOf(index);
  }

  async hits(
    query: KeywordQuery,
    options: { readonly topK?: number },
  ): Promise<SqlServerHits> {
    if (query.kind === 'text') {
      // A blank text is SQL Server's error 7645, and the queryable rejects
      // with its host's driver error, whose shape the package does not
      // know, so the check comes before the statement.
      if (!/[\p{L}\p{N}]/u.test(query.text)) return 'none';
      return ranked(this.#index, 'FREETEXTTABLE', query.text, options.topK);
    }
    const terms = phrases(query.keywords);
    if (terms.length === 0) return 'none';
    const condition = `ISABOUT(${terms
      .map((term) => `FORMSOF(INFLECTIONAL, ${term})`)
      .join(', ')})`;
    return ranked(this.#index, 'CONTAINSTABLE', condition, options.topK);
  }
}

/**
 * `CONTAINSTABLE` with each term one phrase, joined by `operator`; the score
 * is its `RANK`.
 */
function containsTable(
  index: FullTextIndex<Metadata>,
  query: KeywordQuery,
  operator: 'AND' | 'OR',
): SqlServerHits {
  const terms = phrases(termsOf(query));
  if (terms.length === 0) return 'none';
  return ranked(index, 'CONTAINSTABLE', terms.join(` ${operator} `), undefined);
}

/**
 * The rows of a full-text table function, with its `RANK` as the score. With
 * `topK`, the function's `top_n_by_rank` is `topK` when the engine finds that
 * the passages are the table of the index: a view of fewer rows would lose
 * matches after the cut. Which tied matches survive the cut follows the
 * engine (ADR 0018).
 */
function ranked(
  { passages, table }: FullTextIndex<Metadata>,
  from: 'CONTAINSTABLE' | 'FREETEXTTABLE',
  search: string,
  topK: number | undefined,
): SqlServerHits {
  const parameters: Record<string, SqlServerParameter> = {};
  // A condition longer than 4,000 characters reaches the caller as SQL
  // Server's error 4110: the driver binds it as NVARCHAR(MAX), which
  // CONTAINSTABLE and FREETEXTTABLE refuse.
  const condition = bind(parameters, search);
  const matches = (top: string) =>
    `SELECT [KEY] AS [id], [RANK] AS [score] FROM ${from}(${table}, [text], ${condition}${top})`;
  if (topK === undefined) return { sql: matches(''), parameters };
  const top = bind(parameters, topK);
  // `top_n_by_rank` takes a literal or a variable, never an expression, so
  // the engine picks one branch by a startup filter on its own answer.
  const same = `IIF(OBJECT_ID(${bind(parameters, passages)}) = OBJECT_ID(${bind(parameters, table)}), 1, 0)`;
  return {
    sql: `${matches(`, ${top}`)} WHERE ${same} = 1 UNION ALL ${matches('')} WHERE ${same} = 0`,
    parameters,
  };
}

/**
 * Each term as one CONTAINS phrase, `"…"`. A `"` would end the
 * phrase and a `*` before its end makes a prefix term, so each becomes a
 * space, which the word breaker reads as it reads the punctuation. A term
 * with no letter or digit makes no token and acts as a noise word, which
 * gives an AND no rows, so it is dropped. `AND`, `OR`, `NEAR`, `&`, `|`, `!`,
 * `~` and parentheses inside a phrase are text.
 */
function phrases(terms: readonly string[]): string[] {
  return terms
    .map((term) => term.replaceAll(/["*]/g, ' ').trim())
    .filter((term) => /[\p{L}\p{N}]/u.test(term))
    .map((term) => `"${term}"`);
}

/**
 * What CONTAINS matches, each one phrase: a keyword whole, so its words match
 * side by side and in order (ADR 0018), or each white-space word of a text.
 */
const termsOf = (query: KeywordQuery): readonly string[] =>
  query.kind === 'keywords'
    ? query.keywords
    : query.text.split(/\s+/).filter((word) => word !== '');
