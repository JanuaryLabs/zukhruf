import type { FilterFields } from './filter.ts';
import type { Metadata, StoredPassage } from './passage.ts';
import type { Rescored, ScoredPassage } from './scored-passage.ts';

/** A passage field or `metadata.<key>` of the passage type, as in a filter. */
export type FieldOf<P extends StoredPassage> = keyof FilterFields<P> & string;

/** A value that a fragment binds as a parameter. */
type SqlValue = string | number | null;

/** A value that a driver binds: node:sqlite's `SQLInputValue`, which pg and mssql take too. */
type DriverValue = string | number | bigint | null | NodeJS.ArrayBufferView;

/**
 * A part of a fragment: text, a value it binds, SQL that the package wrote
 * for one engine with that engine's placeholders and their values in order,
 * or named relations and the SQL that reads them, which SQL Server writes at
 * the head of its statement (`GroupingSqlOf.with`).
 */
export type Part =
  | string
  | { readonly value: SqlValue }
  | { readonly native: string; readonly parameters: readonly DriverValue[] }
  | {
      readonly with: readonly (readonly [name: Fragment, relation: Fragment])[];
      readonly body: Fragment;
    };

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
 * What the grouping SQL of every engine writes alike, for one statement: SQL
 * text whose holes take fragments, a value as a parameter, and a fresh
 * `"grouping_<n>"` name. Not exported from the package.
 */
export function statementFragments(): {
  readonly sql: (
    text: TemplateStringsArray,
    ...holes: readonly Fragment[]
  ) => Fragment;
  readonly bind: (value: SqlValue) => Fragment;
  readonly alias: () => Fragment;
} {
  let aliases = 0;
  return {
    sql: (text, ...holes) =>
      fragment(
        text.flatMap((part, index) => {
          const hole = holes[index];
          return hole === undefined ? [part] : [part, ...partsOf(hole)];
        }),
      ),
    bind: (value) => fragment([{ value }]),
    alias: () => fragment([`"grouping_${++aliases}"`]),
  };
}

/**
 * The `WITH` of SQLite and Postgres: each relation `MATERIALIZED`, so it is
 * computed once however often it is read. Not exported from the package.
 */
export function materialized(
  relations: readonly (readonly [name: Fragment, relation: Fragment])[],
  body: Fragment,
): Fragment {
  if (relations.length === 0) return body;
  return fragment([
    'WITH ',
    ...relations.flatMap(([name, relation], index) => [
      ...(index === 0 ? [] : [', ']),
      ...partsOf(name),
      ' AS MATERIALIZED (',
      ...partsOf(relation),
      ')',
    ]),
    ' ',
    ...partsOf(body),
  ]);
}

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
 * The SQL of one engine for a grouping (ADR 0028), typed by the fields `F`
 * it reads and the scale `S` of its scores, over a **hits** relation with the
 * columns `"query"` (the index of the query in a batch), `"id"` (the passage)
 * and `"score"` (higher is better, ADR 0005), or a **heads** relation, which
 * adds `"collapse"`, the groups each head stands for. A relation is a whole
 * `SELECT`: a grouping reads it as `(${relation}) ${row}`. A grouping writes
 * its SQL only through it, so a value is always a parameter and a string in a
 * hole does not compile. One that reads more fields goes where fewer are
 * read, so a grouping states only the fields it reads.
 */
export interface GroupingSqlOf<
  in F extends string,
  out S extends ScoreScale = ScoreScale,
> {
  /** SQL text whose holes take fragments only. */
  sql(text: TemplateStringsArray, ...holes: readonly Fragment[]): Fragment;
  /** A value as a parameter of the statement. */
  bind(value: SqlValue): Fragment;
  /** A fresh name for a table expression or a row, so two groupings never clash. */
  alias(): Fragment;
  /**
   * `body` with the named relations of `relations`, each a whole `SELECT`
   * that `body` and the relations after it read by name, and that reads no
   * row outside it: a `WITH`. SQLite and Postgres compute each relation once
   * (`MATERIALIZED`) where the `WITH` stands; SQL Server takes a `WITH` only
   * at the head of a statement, so its statement starts with them.
   */
  with(
    relations: readonly (readonly [name: Fragment, relation: Fragment])[],
    body: Fragment,
  ): Fragment;
  /** The `"query"` of the row `row`: the index of its query in a batch. */
  query(row: Fragment): Fragment;
  /** The `"id"` of the passage of the row `row`. */
  id(row: Fragment): Fragment;
  /** The `"score"` of the row `row`. */
  score(row: Fragment): ScoreColumn<S>;
  /** The `"collapse"` of the row `row` of a heads relation. */
  collapseOf(row: Fragment): Fragment;
  /** A stored field of the passage of the row `row`. */
  field(row: Fragment, field: F): Fragment;
  /**
   * The group values of a field of the passage of the row `row`: each
   * element of an array (SQLite: a JSON array), the value itself otherwise,
   * and one null for an empty array. `join` goes after the row's relation
   * in `FROM`, and gives one row for each value, as `value`.
   */
  values(
    row: Fragment,
    field: F,
  ): { readonly join: Fragment; readonly value: Fragment };
  /** The values of an expression over a group, as one cell, in the order of `order`. */
  collect(value: Fragment, order: Fragment): Fragment;
  /** The `"collapse"` cell of a head: its field, its values (a collected cell), and the collapse of the head it was at the level below. */
  collapse(options: {
    readonly field: F;
    readonly values: Fragment;
    readonly over?: Fragment;
  }): Fragment;
}

/** The grouping SQL of one engine over the passages `P`: it reads every field of `P`. */
export type GroupingSql<
  P extends StoredPassage,
  S extends ScoreScale = ScoreScale,
> = GroupingSqlOf<FieldOf<P>, S>;

/**
 * Strategy (GoF): how the score of a group comes from the scores of its
 * passages, as an SQL aggregate (Elasticsearch's `score_mode`; Dai and
 * Callan's MaxP and SumP). `S` is the scale it takes: a group score of any
 * scale goes where one scale is asked.
 */
export interface GroupScore<in S extends ScoreScale> {
  readonly aggregate: (
    score: ScoreColumn<S>,
    sql: GroupingSqlOf<never>,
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
    sql: GroupingSqlOf<never>,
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
    sql: GroupingSqlOf<never>,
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
  readonly heads: (hits: Fragment, sql: GroupingSql<P, S>) => Fragment;
  /** A type only, never set: the scale it takes and the fields its heads carry. */
  readonly keys?: (scale: S) => K;
}

/** A grouping of any passage type that reads the fields `F`, takes the scale `S`, and whose heads carry `K`: what `over` takes. */
type Below<F extends string, S extends ScoreScale, K extends GroupKeys> = {
  readonly heads: (hits: Fragment, sql: GroupingSqlOf<F, S>) => Fragment;
  readonly keys?: (scale: S) => K;
};

type Level<F extends string> = {
  /** The key: a passage field or `metadata.<key>`, as in a filter. An array-typed field (`readonly string[]`) puts a passage in the group of each of its values. */
  readonly field: F;
  /**
   * The passages without a value (absent or null): `'collapse'` (when
   * absent) puts them in one group, `'expand'` makes each its own group, as
   * Solr's `nullPolicy` (ADR 0025).
   */
  readonly nullPolicy?: 'collapse' | 'expand';
};

/** A grouping of cosine similarities over the passages of `M`: what an exact search groups. */
export type SimilarityGrouping<M extends Metadata> = Grouping<
  StoredPassage<M>,
  'similarity',
  GroupKeys
>;

/**
 * The options of a FieldCollapse: a key and a group score, or a key over the
 * heads of another grouping. A level over another ranks those heads by the
 * scores they have, so only the first level takes a group score, as in
 * Solr's chained collapse filters.
 */
export type FieldCollapseOptions<
  F extends string,
  S extends ScoreScale,
  Over extends GroupKeys | undefined,
  B extends string,
> = Level<F> &
  (
    | {
        /** How a group is scored: `MaxScore` when absent. */
        readonly groupScore?: GroupScore<S>;
        readonly over?: never;
      }
    | {
        /** The grouping whose heads this one collapses (Solr's chained collapse). */
        readonly over: Below<B, S, NonNullable<Over>>;
        readonly groupScore?: never;
      }
  );

/** The fields the heads of a FieldCollapse carry: its own, then those of the grouping it collapses. */
type KeysOf<
  F extends string,
  Over extends GroupKeys | undefined,
> = Over extends GroupKeys
  ? { readonly field: F; readonly over: Over }
  : { readonly field: F };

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
 * Collapse does in `postprocess`. `F` is its field, `S` the scale it takes,
 * `Over` the fields the heads below carry, and `B` the fields the grouping
 * below reads.
 */
export class FieldCollapse<
  const F extends string,
  S extends ScoreScale = ScoreScale,
  Over extends GroupKeys | undefined = undefined,
  B extends string = never,
> {
  readonly #field: F;
  readonly #expandNulls: boolean;
  readonly #groupScore: GroupScore<S>;
  readonly #over: Below<B, S, NonNullable<Over>> | undefined;

  /** A type only, never set: the scale it takes and the fields its heads carry. */
  declare readonly keys?: (scale: S) => KeysOf<F, Over>;

  constructor(options: FieldCollapseOptions<F, S, Over, B>) {
    this.#field = options.field;
    this.#expandNulls = options.nullPolicy === 'expand';
    this.#groupScore = options.groupScore ?? new MaxScore();
    this.#over = options.over;
  }

  /**
   * The heads of `hits`. It reads its field and those of the grouping it
   * collapses, so an engine retriever whose passages lack one does not
   * compile, and the level below writes its SQL into the same statement.
   */
  readonly heads = (hits: Fragment, sql: GroupingSqlOf<F | B, S>): Fragment => {
    const field = this.#field;
    const input = this.#over?.heads(hits, sql) ?? hits;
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
      sql.sql`${g}."score" DESC, ${r}."value"`,
    );
    const collapse = sql.collapse(
      this.#over === undefined
        ? { field, values }
        : { field, values, over: sql.sql`max(${r}."collapse")` },
    );
    // A group is numbered within its query, so the group score joins back on
    // equal numbers: a join on the value itself must match a null to a null,
    // and Postgres runs such a join (`IS NOT DISTINCT FROM`) as a nested loop.
    return sql.with(
      [
        [
          keyed,
          sql.sql`
        SELECT ${sql.query(row)} AS "query", ${sql.id(row)} AS "id", ${sql.score(row)} AS "score", ${value} AS "value", ${alone} AS "alone"${below}
        FROM (${input}) ${row} ${join}
      `,
        ],
        [
          ranked,
          sql.sql`
        SELECT ${k}.*, DENSE_RANK() OVER (PARTITION BY ${k}."query" ORDER BY ${k}."value", ${k}."alone") AS "group", ROW_NUMBER() OVER (PARTITION BY ${k}."query", ${k}."value", ${k}."alone" ORDER BY ${k}."score" DESC, ${k}."id") AS "rank"
        FROM ${keyed} ${k}
      `,
        ],
        [
          grouped,
          sql.sql`
        SELECT ${k}."query", ${k}."group", ${this.#groupScore.aggregate(sql.score(k), sql)} AS "score"
        FROM ${ranked} ${k}
        GROUP BY ${k}."query", ${k}."group"
      `,
        ],
      ],
      sql.sql`
      SELECT ${r}."query" AS "query", ${r}."id" AS "id", max(${g}."score") AS "score", ${collapse} AS "collapse"
      FROM ${ranked} ${r} JOIN ${grouped} ${g} ON ${g}."query" = ${r}."query" AND ${g}."group" = ${r}."group"
      WHERE ${r}."rank" = 1
      GROUP BY ${r}."query", ${r}."id"`,
    );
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
