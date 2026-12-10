import type { PostgresParameter } from '@zukhruf/sql/postgres';

import type { Metadata, StoredPassage } from '../passage.ts';
import type { KeywordQuery } from '../query-bundle.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import { bind } from './bind.ts';
import {
  type PostgresKeywordIndex,
  type TsvectorIndex,
  indexOf,
} from './postgres-keyword-index.ts';

/**
 * The hits of a match (Lucene: the documents that the Scorer of a Query
 * gives), as one Postgres relation with two columns: `"id"`, the id of the
 * passage, and `"score"`, higher is better (ADR 0005). The rows are not
 * ordered and not cut, and the filter is not applied: the retriever does each
 * and joins the passages on the id (ADR 0028). The `$1` placeholders of `sql`
 * take `parameters` in order, so the retriever numbers its own after them.
 * `'none'` when no row can match, so no statement runs.
 */
export type PostgresHits =
  | {
      readonly sql: string;
      readonly parameters: readonly PostgresParameter[];
    }
  | 'none';

/**
 * The trials a match may run before it gives its hits, in the unit that the
 * retriever's `topK` counts: passages, or the heads of its grouping (ADR
 * 0028), so a threshold means the same with and without a grouping.
 */
export interface PostgresCounts {
  /** How many units, among the passages that the call's filter selects, hold the tsquery `query`, counted up to `atMost`. */
  holding(query: string, atMost: number): Promise<number>;
}

/**
 * Strategy (GoF): one way to match a keyword query in Postgres full-text
 * search and score the passages it finds; `PgvectorKeywordRetriever` holds
 * one, and filters, orders and cuts its hits (ADR 0027, ADR 0028).
 * `AllWords` is Meilisearch's `matchingStrategy: 'all'`, and
 * `DropMostFrequent` its `'frequency'` with Typesense's
 * `drop_tokens_threshold` (ADR 0018). Postgres has no OR: it has
 * no IDF and ranks every matched row, so an OR cannot be ranked well or in
 * time at scale.
 */
export interface PostgresMatch<M extends Metadata> {
  /** The keyword index that the match searches; a match of another engine has another index, so a retriever refuses it. */
  readonly index: PostgresKeywordIndex<M>;
  /** The passages of the index that match the query, with their scores. A trial that the match needs, such as the counts of `DropMostFrequent` under the call's filter, runs first, through `counts`. */
  hits(
    query: KeywordQuery,
    options: Omit<RetrieveOptions<StoredPassage<M>>, 'topK'>,
    counts: PostgresCounts,
  ): Promise<PostgresHits>;
}

/** A passage matches when it holds every keyword as a phrase, or every lexeme of a text. */
export class AllWords<
  M extends Metadata = Metadata,
> implements PostgresMatch<M> {
  readonly #index: TsvectorIndex<M>;

  readonly index: PostgresKeywordIndex<M>;

  constructor(index: PostgresKeywordIndex<M>) {
    this.index = index;
    this.#index = indexOf(index);
  }

  async hits(query: KeywordQuery): Promise<PostgresHits> {
    return tsRankCd(this.#index, query);
  }
}

/**
 * Meilisearch's `matchingStrategy: 'frequency'` with Typesense's
 * `drop_tokens_threshold` (ADR 0018): the AND of the terms, and while fewer
 * than the threshold of passages match, the AND without the most frequent
 * term, down to the rarest term alone. A term is a lexeme of a text, as
 * `to_tsvector` makes it, or a keyword, as `phraseto_tsquery` makes it. The
 * frequencies order the drops only: `pg_stats.most_common_elems` of the
 * column, read on the table that holds it when the passages are a view, for
 * the lexemes it lists, and a count capped at its smallest
 * frequency for the others, which are rarer than every listed one. A term
 * that no passage holds is left out. The score is the number of the terms a
 * passage holds plus `ts_rank(column, OR of the terms, 1 | 32)`, which is in
 * [0, 1), so the terms held order first. Under a grouping the threshold
 * counts heads, the unit that `topK` counts (ADR 0028): the most frequent
 * term is dropped while fewer than the threshold of groups match, and such a
 * count reads every passage that holds the terms, since a group is known only
 * once all of them are read.
 */
export class DropMostFrequent<
  M extends Metadata = Metadata,
> implements PostgresMatch<M> {
  readonly #index: TsvectorIndex<M>;
  readonly #threshold: number;
  readonly index: PostgresKeywordIndex<M>;

  constructor(
    index: PostgresKeywordIndex<M>,
    options: {
      /** Drop the most frequent term while fewer than this many passages match, or groups under a grouping: 10 when absent. */
      readonly dropTokensThreshold?: number;
    } = {},
  ) {
    this.index = index;
    this.#index = indexOf(index);
    this.#threshold = thresholdOf(options.dropTokensThreshold ?? 10);
  }

  async hits(
    query: KeywordQuery,
    options: Omit<RetrieveOptions<StoredPassage<M>>, 'topK'>,
    counts: PostgresCounts,
  ): Promise<PostgresHits> {
    const terms = await this.#rarestFirst(query, options.signal);
    const threshold = Math.ceil(this.#threshold);
    let kept = terms.length;
    while (
      kept > 1 &&
      (await counts.holding(allOf(terms.slice(0, kept)), threshold)) <
        this.#threshold
    ) {
      kept -= 1;
    }
    if (kept === 0) return 'none';
    return this.#scored(terms.slice(0, kept), terms);
  }

  /**
   * The terms of the query that some passage holds, each as a tsquery, rarest
   * first. One statement reads the terms and the frequencies that `pg_stats`
   * lists; a second counts the lexemes that it does not list.
   */
  async #rarestFirst(
    query: KeywordQuery,
    signal: AbortSignal | undefined,
  ): Promise<readonly string[]> {
    const { queryable, passages, columnName, configuration } = this.#index;
    const parameters: PostgresParameter[] = [];
    // The configuration is a parameter too, so its text is never SQL.
    const regconfig = `${bind(parameters, configuration)}::regconfig`;
    const terms =
      query.kind === 'keywords'
        ? `SELECT DISTINCT phraseto_tsquery(${regconfig}, k)::text AS "query", tsvector_to_array(to_tsvector(${regconfig}, k)) AS "lexemes"
           FROM unnest(${bind(parameters, query.keywords)}::text[]) AS k
           WHERE numnode(phraseto_tsquery(${regconfig}, k)) > 0`
        : `SELECT ${lexemeQuery('e."lexeme"')}::text AS "query", ARRAY[e."lexeme"] AS "lexemes"
           FROM unnest(to_tsvector(${regconfig}, ${bind(parameters, query.text)})) AS e`;
    const relation = `${bind(parameters, passages)}::regclass`;
    const name = bind(parameters, columnName);
    signal?.throwIfAborted();
    // A view has no statistics, so "indexed" follows the passages through
    // their views to the table whose column of that name they read: the
    // columns the rule of a view reads are in pg_depend.
    // information_schema.view_column_usage lists them only to an owner of the
    // table, and a host often reads as a role that owns none.
    const rows = await queryable.query(
      `
      WITH RECURSIVE "read" AS (
        SELECT c.oid AS "relation", c.relkind
        FROM pg_class c WHERE c.oid = ${relation}
        UNION ALL
        SELECT t.oid, t.relkind
        FROM "read" v
        JOIN pg_rewrite w ON w.ev_class = v."relation"
        JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = w.oid
          AND d.refclassid = 'pg_class'::regclass AND d.refobjid <> v."relation"
        JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
          AND a.attname = ${name} AND a.atttypid = 'tsvector'::regtype
        JOIN pg_class t ON t.oid = d.refobjid
        WHERE v.relkind = 'v'),
      "indexed" AS (
        SELECT r."relation" FROM "read" r WHERE r.relkind <> 'v'
        ORDER BY r."relation" LIMIT 1),
      "term" AS (${terms}),
      "common" AS (
        SELECT e."lexeme", e."frequency"
        FROM "indexed" i
        JOIN pg_class c ON c.oid = i."relation"
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_stats s ON s.schemaname = n.nspname AND s.tablename = c.relname,
        unnest(s.most_common_elems::text::text[], s.most_common_elem_freqs) AS e("lexeme", "frequency")
        WHERE s.attname = ${name} AND e."lexeme" IS NOT NULL)
      SELECT t."query",
        (SELECT min(c."frequency") FROM "common" c WHERE c."lexeme" = ANY (t."lexemes"))::float8 AS "listed",
        ARRAY(
          SELECT ${lexemeQuery('l')}::text
          FROM unnest(t."lexemes") AS l
          WHERE NOT EXISTS (SELECT 1 FROM "common" c WHERE c."lexeme" = l)) AS "unlisted",
        (SELECT ceil((SELECT min(c."frequency") FROM "common" c) * greatest(r.reltuples, 1))
         FROM "indexed" i JOIN pg_class r ON r.oid = i."relation")::int8::text AS "cap"
      FROM "term" t`,
      parameters,
      signal === undefined ? {} : { signal },
    );
    // The cap is int8 text, or NULL when the passages have no statistics.
    const cap = rows[0]?.['cap'];
    const counts = await this.#counted(
      [...new Set(rows.flatMap((row) => textsOf(row['unlisted'])))],
      typeof cap === 'string' ? cap : null,
      signal,
    );
    return rows
      .flatMap((row) => {
        const query = String(row['query']);
        const unlisted = textsOf(row['unlisted']).map(
          (lexeme) => counts.get(lexeme) ?? 0,
        );
        if (unlisted.length === 0) {
          return [{ query, listed: true, frequency: Number(row['listed']) }];
        }
        // A phrase holds every lexeme, so one that no passage holds leaves
        // the term out, and its rarest lexeme bounds its frequency.
        const frequency = Math.min(...unlisted);
        return frequency === 0 ? [] : [{ query, listed: false, frequency }];
      })
      .toSorted(
        (a, b) =>
          Number(a.listed) - Number(b.listed) ||
          a.frequency - b.frequency ||
          codeUnitOrder(a.query, b.query),
      )
      .map(({ query }) => query);
  }

  /**
   * The passages that hold each lexeme, each count stopped at `cap`, or not
   * stopped when the column has no statistics. Each is a materialized CTE,
   * as the trial count of the retriever's `PostgresCounts` reads it.
   */
  async #counted(
    lexemes: readonly string[],
    cap: string | null,
    signal: AbortSignal | undefined,
  ): Promise<ReadonlyMap<string, number>> {
    if (lexemes.length === 0) return new Map();
    const { queryable, passages, column } = this.#index;
    const parameters: PostgresParameter[] = [];
    const limit = bind(parameters, cap);
    const holding = lexemes.map(
      (lexeme, i) =>
        `"holding${i}" AS MATERIALIZED (SELECT 1 FROM ${passages} p WHERE p.${column} @@ ${bind(parameters, lexeme)}::tsquery)`,
    );
    const counts = lexemes.map(
      (_, i) =>
        `(SELECT count(*) FROM (SELECT 1 FROM "holding${i}" LIMIT ${limit}::int8) s)::int AS "${i}"`,
    );
    signal?.throwIfAborted();
    const [row] = await queryable.query(
      `WITH ${holding.join(', ')} SELECT ${counts.join(', ')}`,
      parameters,
      signal === undefined ? {} : { signal },
    );
    return new Map(lexemes.map((lexeme, i) => [lexeme, Number(row?.[i])]));
  }

  /** The passages that hold every kept term, scored by the terms they hold, then `ts_rank` against the OR of every term. */
  #scored(kept: readonly string[], terms: readonly string[]): PostgresHits {
    const { passages, column } = this.#index;
    const parameters: PostgresParameter[] = [];
    const every = bind(parameters, terms);
    const any = bind(parameters, terms.map((term) => `(${term})`).join(' | '));
    const tsquery = bind(parameters, allOf(kept));
    return {
      sql: `
        SELECT p."id" AS "id",
          (SELECT count(*) FROM unnest(${every}::tsquery[]) AS t WHERE p.${column} @@ t)::float8
            + ts_rank(p.${column}, ${any}::tsquery, 33)::float8 AS "score"
        FROM ${passages} p
        WHERE p.${column} @@ ${tsquery}::tsquery`,
      parameters,
    };
  }
}

/** A threshold the type cannot refuse: NaN, an infinity, zero or less. */
function thresholdOf(dropTokensThreshold: number): number {
  if (Number.isFinite(dropTokensThreshold) && dropTokensThreshold > 0) {
    return dropTokensThreshold;
  }
  throw new RangeError(
    `The dropTokensThreshold of DropMostFrequent is a positive finite number, not ${String(dropTokensThreshold)}`,
  );
}

/**
 * The SQL of a lexeme as a tsquery of that lexeme alone: single-quoted, its
 * backslashes and quotes doubled, so no character of it is tsquery syntax.
 */
const lexemeQuery = (lexeme: string): string =>
  `(chr(39) || replace(replace(${lexeme}, chr(92), chr(92) || chr(92)), chr(39), chr(39) || chr(39)) || chr(39))::tsquery`;

const codeUnitOrder = (a: string, b: string): number => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

/** The texts of a `text[]` cell, as the driver gives an array. */
const textsOf = (cell: unknown): string[] =>
  Array.isArray(cell) ? cell.map(String) : [];

/** The AND of tsqueries as Postgres writes them, each in parentheses. */
const allOf = (terms: readonly string[]): string =>
  terms.map((term) => `(${term})`).join(' & ');

/** The passages that hold every term, with `ts_rank_cd` as their score. */
function tsRankCd(
  { passages, column, configuration }: TsvectorIndex<Metadata>,
  query: KeywordQuery,
): PostgresHits {
  if (query.kind === 'text' && query.text.trim() === '') return 'none';
  const parameters: PostgresParameter[] = [];
  // The configuration is a parameter too, so its text is never SQL.
  const regconfig = `${bind(parameters, configuration)}::regconfig`;
  // Each keyword is one phraseto_tsquery, its lexemes in order (ADR 0018);
  // a text is one plainto_tsquery, the AND of its lexemes as the
  // configuration reads them. Both read plain text: `&`, `|`, `!`, `<->`,
  // `:*` and quotes stay text, never operators.
  const tsquery =
    query.kind === 'keywords'
      ? query.keywords
          .map(
            (keyword) =>
              `phraseto_tsquery(${regconfig}, ${bind(parameters, keyword)})`,
          )
          .join(' && ')
      : `plainto_tsquery(${regconfig}, ${bind(parameters, query.text)})`;
  return {
    sql: `
      SELECT p."id" AS "id", ts_rank_cd(p.${column}, q."query") AS "score"
      FROM ${passages} p CROSS JOIN (SELECT ${tsquery} AS "query") q
      WHERE p.${column} @@ q."query"`,
    parameters,
  };
}
