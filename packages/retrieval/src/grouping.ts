import type { FilterFields } from './filter.ts';
import type { StoredPassage } from './passage.ts';
import type { Rescored, ScoredPassage } from './scored-passage.ts';

/** A passage field or `metadata.<key>` of the passage type, as in a filter. */
export type FieldOf<P extends StoredPassage> = keyof FilterFields<P> & string;

/** A value that a fragment binds as a parameter. */
type SqlValue = string | number | null;

/**
 * A part of a fragment: text, a value it binds, or SQL that the package
 * wrote for one engine with that engine's placeholders and their values in
 * order.
 */
export type Part =
  | string
  | { readonly value: SqlValue }
  | { readonly native: string; readonly parameters: readonly unknown[] };

const bridge: {
  fragment: (parts: readonly Part[]) => Fragment;
  partsOf: (fragment: Fragment) => readonly Part[];
} = {
  fragment: () => {
    throw new Error('retrieval: the Fragment class has not loaded');
  },
  partsOf: () => {
    throw new Error('retrieval: the Fragment class has not loaded');
  },
};

/**
 * A piece of SQL that the package or a host wrote with `GroupingSql`: text
 * and the values it binds, never a string from a caller. Only `GroupingSql`
 * makes one, so a value is always a parameter of the statement.
 */
export class Fragment {
  readonly #parts: readonly Part[];

  static {
    bridge.fragment = (parts) => new Fragment(parts);
    bridge.partsOf = (fragment) => fragment.#parts;
  }

  private constructor(parts: readonly Part[]) {
    this.#parts = parts;
  }
}

/** A fragment of text and values. Not exported from the package. */
export const fragment = (parts: readonly Part[]): Fragment =>
  bridge.fragment(parts);

/** The text and values of a fragment, in order. Not exported from the package. */
export const partsOf = (value: Fragment): readonly Part[] =>
  bridge.partsOf(value);

/**
 * The scale of the scores of a search. bm25, `ts_rank_cd` and `RANK` add up
 * the evidence of the terms, so a sum of them means more evidence; a cosine
 * similarity does not add up, and a sum of them ranks the document with the
 * most passages (ADR 0028).
 */
export type ScoreScale = 'additive' | 'similarity';

declare const scale: unique symbol;

/** The score column of a hits or heads relation, typed by its scale. */
export type ScoreColumn<S extends ScoreScale> = Fragment & {
  readonly [scale]?: S;
};

/**
 * The SQL of one engine for a grouping (ADR 0028), over a **hits** relation
 * with the columns `"query"` (the index of the query in a batch), `"id"`
 * (the passage) and `"score"` (higher is better, ADR 0005), or a **heads**
 * relation, which adds `"collapse"`, the groups each head stands for. A
 * relation is a whole `SELECT`: a grouping reads it as `(${relation}) ${row}`.
 * A grouping writes its SQL only through it, so a value is always a
 * parameter and a string in a hole does not compile. Each engine gives one.
 */
export interface GroupingSql<in out P extends StoredPassage> {
  /** SQL text whose holes take fragments only. */
  sql(text: TemplateStringsArray, ...holes: readonly Fragment[]): Fragment;
  /** A value as a parameter of the statement. */
  bind(value: SqlValue): Fragment;
  /** A fresh name for a table expression or a row, so two groupings never clash. */
  alias(): Fragment;
  /** The `"query"` of the row `row`: the index of its query in a batch. */
  query(row: Fragment): Fragment;
  /** The `"id"` of the passage of the row `row`. */
  id(row: Fragment): Fragment;
  /** The `"score"` of the row `row`. */
  score<S extends ScoreScale>(row: Fragment): ScoreColumn<S>;
  /** The `"collapse"` of the row `row` of a heads relation. */
  collapseOf(row: Fragment): Fragment;
  /** A stored field of the passage of the row `row`. */
  field(row: Fragment, field: FieldOf<P>): Fragment;
  /**
   * The group values of a field of the passage of the row `row`: each
   * element of an array (SQLite: a JSON array), the value itself otherwise,
   * and one null for an empty array. `join` goes after the row's relation
   * in `FROM`, and gives one row for each value, as `value`.
   */
  values(
    row: Fragment,
    field: FieldOf<P>,
  ): { readonly join: Fragment; readonly value: Fragment };
  /** The values of an expression over a group, as one cell, in the order of `order`. */
  collect(value: Fragment, order: Fragment): Fragment;
  /** The `"collapse"` cell of a head: its field, its values (a collected cell), and the collapse of the head it was at the level below. */
  collapse(options: {
    readonly field: FieldOf<P>;
    readonly values: Fragment;
    readonly over?: Fragment;
  }): Fragment;
}

/**
 * Strategy (GoF): how the score of a group comes from the scores of its
 * passages, as an SQL aggregate (Elasticsearch's `score_mode`; Dai and
 * Callan's MaxP and SumP). `S` is the scale it takes: a group score of any
 * scale goes where one scale is asked.
 */
export interface GroupScore<in S extends ScoreScale> {
  readonly aggregate: (
    score: ScoreColumn<S>,
    sql: GroupingSql<StoredPassage>,
  ) => Fragment;
}

/**
 * MaxP: the score of the best passage of the group, the default of every
 * engine that groups (Elasticsearch, OpenSearch, Solr, Milvus, Qdrant,
 * Weaviate, Typesense, Vespa). Any scale.
 */
export class MaxScore implements GroupScore<ScoreScale> {
  readonly aggregate = (
    score: ScoreColumn<ScoreScale>,
    sql: GroupingSql<StoredPassage>,
  ): Fragment => sql.sql`max(${score})`;
}

/**
 * SumP (Dai and Callan 2019; Elasticsearch `score_mode: sum`; Vespa
 * `sum()`): the sum of the scores of the group's passages. Keyword scores
 * only: a sum of similarities ranks the document with the most passages, and
 * Elasticsearch's nested kNN and Vespa allow only the best for vectors, so
 * an embedding retriever does not take it.
 */
export class SumScore implements GroupScore<'additive'> {
  readonly aggregate = (
    score: ScoreColumn<'additive'>,
    sql: GroupingSql<StoredPassage>,
  ): Fragment => sql.sql`sum(${score})`;
}

/** The fields of a grouping as a type, outermost first: what its heads carry. */
export type GroupKeys = {
  readonly field: string;
  readonly over?: GroupKeys;
};

/**
 * The port of a grouping (Lucene's Collector; Elasticsearch's
 * `SinglePassGroupingCollector`): turns the hits of a search into heads, one
 * row per head, unique by id, with the score of its group and the groups it
 * stands for (ADR 0028). It reads every hit, so a match does not cut its
 * hits for it. `S` is the scale of the scores it takes, and `K` the fields
 * its heads carry. The package ships `FieldCollapse`; a host writes another
 * through `GroupingSql`, and its own tests check that its heads keep the
 * columns of a heads relation and give a passage once.
 */
export interface Grouping<
  P extends StoredPassage,
  in S extends ScoreScale,
  out K extends GroupKeys,
> {
  readonly heads: (hits: Fragment, sql: GroupingSql<P>) => Fragment;
  /** A type only, never set: the scale it takes and the fields its heads carry. */
  readonly keys?: (scale: S) => K;
}

/** Any grouping, of any passage type and scale: what `over` takes. A retriever checks its fields. */
type Nested = {
  readonly heads: (hits: Fragment, sql: never) => Fragment;
  readonly keys?: (scale: never) => GroupKeys;
};

/** Every field of a grouping's keys. */
type FieldsOf<K extends GroupKeys> =
  | K['field']
  | (K extends { readonly over: infer O extends GroupKeys }
      ? FieldsOf<O>
      : never);

type Level = {
  /** The key: a passage field or `metadata.<key>`, as in a filter. An array-typed field (`readonly string[]`) puts a passage in the group of each of its values. */
  readonly field: string;
  /**
   * The passages without a value (absent or null): `'collapse'` (when
   * absent) puts them in one group, `'expand'` makes each its own group, as
   * Solr's `nullPolicy` (ADR 0025).
   */
  readonly nullPolicy?: 'collapse' | 'expand';
};

/**
 * The options of a FieldCollapse: a key and a group score, or a key over the
 * heads of another grouping. A level over another ranks those heads by the
 * scores they have, so only the first level takes a group score, as in
 * Solr's chained collapse filters.
 */
export type FieldCollapseOptions = Level &
  (
    | {
        /** How a group is scored: `MaxScore` when absent. */
        readonly groupScore?: GroupScore<never>;
        readonly over?: never;
      }
    | {
        /** The grouping whose heads this one collapses (Solr's chained collapse). */
        readonly over: Nested;
        readonly groupScore?: never;
      }
  );

type ScaleOf<O extends FieldCollapseOptions> = O extends {
  readonly groupScore: GroupScore<infer S>;
}
  ? S
  : O extends {
        readonly over: { readonly keys?: (scale: infer S) => GroupKeys };
      }
    ? S
    : ScoreScale;

type KeysOf<O extends FieldCollapseOptions> = {
  readonly field: O['field'];
} & (O extends { readonly over: { readonly keys?: (scale: never) => infer K } }
  ? { readonly over: K }
  : unknown);

/**
 * Field collapsing on one stored field (Elasticsearch `collapse`, Solr's
 * `CollapsingQParser`, Qdrant's and Milvus's `group_by`): the best passage of
 * each value of the field heads its group, with the group's score
 * (`groupScore`, `MaxScore` when absent), so `topK` counts groups (ADR 0028).
 * The type of the field decides whether it is multi-valued: an array-typed
 * field puts a passage in the group of each of its values, as Vespa, Qdrant
 * and Weaviate do. A passage that heads several groups is one head, which
 * carries every value it heads, best group first, and the score of its best
 * group, because a list of this package is unique by id. `over` collapses
 * the heads of another grouping, as Solr chains collapse filters, and each
 * head carries the values it stood for at each level.
 *
 * It holds no passage type: an engine retriever checks the fields against
 * its passages, so a field the passages lack does not compile there, as a
 * Collapse does in `postprocess`.
 */
export class FieldCollapse<const O extends FieldCollapseOptions> {
  readonly #field: string;
  readonly #expandNulls: boolean;
  readonly #groupScore: GroupScore<never>;
  readonly #over: Nested | undefined;

  /** A type only, never set: the scale it takes and the fields its heads carry. */
  declare readonly keys?: (scale: ScaleOf<O>) => KeysOf<O>;

  constructor(options: O) {
    this.#field = options.field;
    this.#expandNulls = options.nullPolicy === 'expand';
    this.#groupScore = options.groupScore ?? new MaxScore();
    this.#over = options.over;
  }

  readonly heads = <P extends StoredPassage>(
    hits: Fragment,
    sql: GroupingSql<P> &
      (FieldsOf<KeysOf<O>> extends FieldOf<P> ? unknown : never),
  ): Fragment => {
    // The retriever's type checks the fields against P, so the field is one.
    const field = this.#field as FieldOf<P>;
    // `heads` of a level below takes this level's GroupingSql: one statement.
    const input = this.#over?.heads(hits, sql as never) ?? hits;
    const [row, keyed, grouped, ranked, k, g, r] = [
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
    ];
    const { join, value } = sql.values(row, field);
    const alone = this.#expandNulls
      ? sql.sql`CASE WHEN ${value} IS NULL THEN ${sql.id(row)} END`
      : sql.sql`NULL`;
    const below =
      this.#over === undefined
        ? sql.sql``
        : sql.sql`, ${sql.collapseOf(row)} AS "collapse"`;
    const values = sql.collect(
      sql.sql`${r}."value"`,
      sql.sql`${r}."group" DESC, ${r}."value"`,
    );
    const collapse = sql.collapse(
      this.#over === undefined
        ? { field, values }
        : { field, values, over: sql.sql`max(${r}."collapse")` },
    );
    return sql.sql`WITH ${keyed} AS MATERIALIZED (
        SELECT ${sql.query(row)} AS "query", ${sql.id(row)} AS "id", ${sql.score(row)} AS "score", ${value} AS "value", ${alone} AS "alone"${below}
        FROM (${input}) ${row} ${join}
      ),
      ${grouped} AS MATERIALIZED (
        SELECT ${k}."query", ${k}."value", ${k}."alone", ${this.#groupScore.aggregate(sql.score(k), sql as never)} AS "score"
        FROM ${keyed} ${k}
        GROUP BY ${k}."query", ${k}."value", ${k}."alone"
      ),
      ${ranked} AS (
        SELECT ${k}.*, ${g}."score" AS "group", ROW_NUMBER() OVER (PARTITION BY ${k}."query", ${k}."value", ${k}."alone" ORDER BY ${k}."score" DESC, ${k}."id") AS "rank"
        FROM ${keyed} ${k} JOIN ${grouped} ${g} ON ${g}."query" = ${k}."query" AND ${g}."value" IS ${k}."value" AND ${g}."alone" IS ${k}."alone"
      )
      SELECT ${r}."query" AS "query", ${r}."id" AS "id", max(${r}."group") AS "score", ${collapse} AS "collapse"
      FROM ${ranked} ${r}
      WHERE ${r}."rank" = 1
      GROUP BY ${r}."query", ${r}."id"`;
  };
}

/**
 * One group value of a field: an element of an array field, or null for an
 * empty array; else the field's value, null when it can be absent or null.
 */
export type GroupValue<
  P extends StoredPassage,
  F extends string,
> = F extends keyof FilterFields<P>
  ? FilterFields<P>[F] extends readonly (infer E)[] | null | undefined
    ? Exclude<E, undefined> | null
    : null extends FilterFields<P>[F]
      ? Exclude<FilterFields<P>[F], undefined> | null
      : undefined extends FilterFields<P>[F]
        ? Exclude<FilterFields<P>[F], undefined> | null
        : FilterFields<P>[F]
  : never;

/** The `collapse` of a head: the field, the values the head stands for, and the same of the level below. */
export type Collapsed<P extends StoredPassage, K extends GroupKeys> = {
  readonly field: K['field'];
  readonly values: readonly GroupValue<P, K['field']>[];
} & (K extends { readonly over: infer O extends GroupKeys }
  ? { readonly over: Collapsed<P, O> }
  : unknown);

/**
 * A head: the item of its search with the score of its group in `score`
 * (ADR 0024), and the groups it stands for in `collapse`.
 */
export type Head<
  I extends ScoredPassage<StoredPassage>,
  K extends GroupKeys,
> = Rescored<I> & { readonly collapse: Collapsed<I['passage'], K> };

/** The item of an engine retriever: a scored passage without a grouping, a head with one. */
export type ItemOf<
  P extends StoredPassage,
  G extends Grouping<P, never, GroupKeys> | undefined,
> = G extends { readonly keys?: (scale: never) => infer K extends GroupKeys }
  ? Head<ScoredPassage<P>, K>
  : ScoredPassage<P>;
