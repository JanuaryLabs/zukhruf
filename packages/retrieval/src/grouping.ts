import type { FilterFields } from './filter.ts';
import type { Metadata, StoredPassage } from './passage.ts';
import type { Rescored, ScoredPassage } from './scored-passage.ts';

/** A passage field or `metadata.<key>` of the passage type, as in a filter. */
export type FieldOf<P extends StoredPassage> = keyof FilterFields<P> & string;

/** A value that a fragment binds as a parameter. */
export type SqlValue = string | number | null;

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

/**
 * The SQL of one engine for a grouping (ADR 0028), typed by the fields `F`
 * it reads and the scale `S` of its scores, over a **hits** relation with the
 * columns `"query"` (the index of the query in a batch), `"id"` (the passage)
 * and `"score"` (higher is better, ADR 0005), a **heads** relation, which
 * adds `"collapse"`, the groups each head stands for, or a **members**
 * relation, which adds `"head"`: a row for each hit and each head whose
 * groups it falls in. A relation is a whole
 * `SELECT`: a grouping reads it as `(${relation}) ${row}`. A grouping writes
 * its SQL only through it, so a value is always a parameter and a string in a
 * hole does not compile. One that reads more fields goes where fewer are
 * read, so a grouping states only the fields it reads.
 */
export interface GroupingSqlOf<
  in F extends string,
  out S extends ScoreScale = ScoreScale,
> {
  /** The scale of the scores of the search. */
  readonly scale: S;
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
  score(row: Fragment): Fragment;
  /** The `"collapse"` of the row `row` of a heads relation. */
  collapseOf(row: Fragment): Fragment;
  /** The `"head"` of the row `row` of a members relation: the id of the head whose groups its hit falls in. */
  head(row: Fragment): Fragment;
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
  /** The `"collapse"` cell of a head: its field, its null policy, its values (a collected cell), and the collapse of the head it was at the level below. */
  collapse(options: {
    readonly field: F;
    readonly nullPolicy: NullPolicy;
    readonly values: Fragment;
    readonly over?: Fragment;
  }): Fragment;
  /**
   * The `"innerHits"` cell of a head: the count of its members, and the ids
   * of the members it gives, best first (a collected cell, none when null),
   * unless it gives the total only.
   */
  innerHits(options: {
    readonly total: Fragment;
    readonly hits?: Fragment;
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
 * Callan's MaxP and SumP) of `score`, the score column. `S` is the scale it
 * takes, the `scale` of `sql`: a group score of any scale goes where one
 * scale is asked.
 */
export interface GroupScore<in S extends ScoreScale> {
  readonly aggregate: (
    score: Fragment,
    sql: GroupingSqlOf<never, S>,
  ) => Fragment;
}

/**
 * MaxP: the score of the best passage of the group, the default of every
 * engine that groups (Elasticsearch, OpenSearch, Solr, Milvus, Qdrant,
 * Weaviate, Typesense, Vespa). Any scale. An approximate search takes a
 * collapse of this score only, as Elasticsearch's nested kNN supports only
 * `score_mode` max (ADR 0028).
 */
export class MaxScore implements GroupScore<ScoreScale> {
  // Without a private member, any group score of the same shape would be a
  // MaxScore, and an approximate search would take it.
  declare private readonly max: true;

  readonly aggregate = (score: Fragment, sql: GroupingSqlOf<never>): Fragment =>
    sql.sql`max(${score})`;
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
    score: Fragment,
    sql: GroupingSqlOf<never, 'additive'>,
  ): Fragment => sql.sql`sum(${score})`;
}

/**
 * What a head carries of its members: `'hits'`, the best of them and their
 * count, or `'total'`, their count only (Solr's `expand.rows=0`).
 */
export type MembersShape = 'hits' | 'total';

/**
 * What the heads of a grouping carry, outermost first: its field and its null
 * policy, the same of the grouping below, and its members under an
 * `InnerHits`.
 */
export type GroupKeys = {
  readonly field: string;
  readonly nullPolicy: NullPolicy;
  readonly over?: GroupKeys;
  readonly innerHits?: MembersShape;
};

/** The keys of a grouping without members: what a FieldCollapse or an InnerHits takes as `over`, since a level above would drop the members. */
export type LevelKeys = GroupKeys & { readonly innerHits?: never };

/**
 * The port of a grouping (Lucene's Collector; Elasticsearch's
 * `SinglePassGroupingCollector`): turns the hits of a search into heads, one
 * row per head, unique by id, with the score of its group and the groups it
 * stands for (ADR 0028). It reads every hit, so a match does not cut its
 * hits for it. `S` is the scale of the scores it takes, and `K` the keys that
 * its heads carry. `members` gives the hits under each head, which
 * `InnerHits` reads. The package ships `FieldCollapse` and `InnerHits`; a
 * host writes another through `GroupingSql`, and its own tests check that
 * its heads keep the columns of a heads relation and give a passage once.
 */
export interface Grouping<
  P extends StoredPassage,
  in S extends ScoreScale,
  out K extends GroupKeys,
> {
  readonly heads: (hits: Fragment, sql: GroupingSql<P, S>) => Fragment;
  /**
   * A members relation over `hits`: each hit, with each head whose groups it
   * falls in, through every level, once for each pair; a head is a member of
   * its own groups.
   */
  readonly members: (hits: Fragment, sql: GroupingSql<P, S>) => Fragment;
  /**
   * The heads `heads`, a heads relation cut to the ones a call gives, with
   * the `"innerHits"` cell of each, and a row for each member it gives, whose
   * `"innerHits"` is null: what `InnerHits` adds. A retriever runs it when
   * it is set.
   */
  readonly innerHits?: (
    hits: Fragment,
    heads: Fragment,
    sql: GroupingSql<P, S>,
  ) => Fragment;
  /** What its heads carry, which their `"collapse"` cells state too: the type of a head reads it. */
  readonly keys: K;
}

/** A grouping of any passage type that reads the fields `F`, takes the scale `S`, and whose heads carry `K`: what `over` takes. */
export type GroupingBelow<
  F extends string,
  S extends ScoreScale,
  K extends GroupKeys,
> = {
  readonly heads: (hits: Fragment, sql: GroupingSqlOf<F, S>) => Fragment;
  readonly members: (hits: Fragment, sql: GroupingSqlOf<F, S>) => Fragment;
  readonly keys: K;
};

/**
 * What the passages without a value (absent or null) make: `'collapse'` puts
 * them in one group, `'expand'` makes each its own group, as Solr's
 * `nullPolicy` (ADR 0025).
 */
export type NullPolicy = 'collapse' | 'expand';

/** A field and what the passages without a value of it make. */
export type CollapseLevel<
  F extends string,
  N extends NullPolicy = NullPolicy,
> = {
  /** The key: a passage field or `metadata.<key>`, as in a filter. An array-typed field (`readonly string[]`) puts a passage in the group of each of its values. */
  readonly field: F;
  /** `'collapse'` when absent. */
  readonly nullPolicy?: N;
};

/** A grouping of cosine similarities over the passages of `M`: what an exact search groups. */
export type SimilarityGrouping<M extends Metadata> = Grouping<
  StoredPassage<M>,
  'similarity',
  GroupKeys
>;

/**
 * The grouping that an approximate search runs over the passages of `M`: one
 * `FieldCollapse` of cosine similarities scored by `MaxScore`, as Qdrant's
 * group search keys on one field and Elasticsearch's nested kNN scores a
 * parent by its best passage. It walks the index for passages of groups it
 * has not headed (ADR 0028), so a chain, a sum, an `InnerHits` or a host
 * grouping, whose groups the walk cannot read, does not compile there.
 */
export type ApproximateGrouping<M extends Metadata> = FieldCollapse<
  FieldOf<StoredPassage<M>>,
  'similarity',
  undefined,
  never,
  MaxScore,
  NullPolicy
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
  Over extends LevelKeys | undefined,
  B extends string,
  Score extends GroupScore<S> = GroupScore<S>,
  N extends NullPolicy = NullPolicy,
> = CollapseLevel<F, N> &
  (
    | {
        /** How a group is scored: `MaxScore` when absent. */
        readonly groupScore?: Score & GroupScore<S>;
        readonly over?: never;
      }
    | {
        /** The grouping whose heads this one collapses (Solr's chained collapse). */
        readonly over: GroupingBelow<B, S, NonNullable<Over>>;
        readonly groupScore?: never;
      }
  );

/** The keys of a FieldCollapse: its field and null policy, then the keys of the grouping it collapses. */
export type FieldCollapseKeys<
  F extends string,
  Over extends LevelKeys | undefined,
  N extends NullPolicy,
> = Over extends LevelKeys
  ? { readonly field: F; readonly nullPolicy: N; readonly over: Over }
  : { readonly field: F; readonly nullPolicy: N };

/**
 * The keys of a level, whose null policy is `'collapse'` when absent (ADR
 * 0025). An overload, because TypeScript does not resolve
 * `FieldCollapseKeys` for an `Over` it does not know yet.
 */
function levelKeys<
  F extends string,
  Over extends LevelKeys | undefined,
  N extends NullPolicy,
>(
  level: CollapseLevel<F, N>,
  over: { readonly keys: NonNullable<Over> } | undefined,
): FieldCollapseKeys<F, Over, N>;
function levelKeys(
  { field, nullPolicy = 'collapse' }: CollapseLevel<string>,
  over: { readonly keys: LevelKeys } | undefined,
): LevelKeys {
  return over === undefined
    ? { field, nullPolicy }
    : { field, nullPolicy, over: over.keys };
}

/** The group score of a FieldCollapse: `MaxScore` when absent, as its type parameter `Score` is. */
function scoreOfGroup<S extends ScoreScale, Score extends GroupScore<S>>(
  given: Score | undefined,
): Score;
function scoreOfGroup(
  given: GroupScore<ScoreScale> | undefined,
): GroupScore<ScoreScale> {
  return given ?? new MaxScore();
}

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
 * `Over` the fields the heads below carry, `B` the fields the grouping
 * below reads, and `N` its null policy, which a fusion reads (ADR 0028).
 */
export class FieldCollapse<
  const F extends string,
  S extends ScoreScale = ScoreScale,
  Over extends LevelKeys | undefined = undefined,
  B extends string = never,
  Score extends GroupScore<S> = MaxScore,
  const N extends NullPolicy = 'collapse',
> {
  /** The key. */
  readonly field: F;
  /** What a passage without a value makes: one group, or a group of its own. */
  readonly nullPolicy: NullPolicy;
  readonly #over: GroupingBelow<B, S, NonNullable<Over>> | undefined;

  /** What its heads carry: its field and null policy, then the keys of the grouping it collapses. */
  readonly keys: FieldCollapseKeys<F, Over, N>;

  /** How a group is scored; an approximate search takes `MaxScore` only (ADR 0028). */
  readonly groupScore: Score;

  constructor(options: FieldCollapseOptions<F, S, Over, B, Score, N>) {
    this.field = options.field;
    this.keys = levelKeys<F, Over, N>(options, options.over);
    this.nullPolicy = this.keys.nullPolicy;
    this.groupScore = scoreOfGroup<S, Score>(options.groupScore);
    this.#over = options.over;
  }

  /**
   * The heads of `hits`. It reads its field and those of the grouping it
   * collapses, so an engine retriever whose passages lack one does not
   * compile, and the level below writes its SQL into the same statement.
   */
  readonly heads = (hits: Fragment, sql: GroupingSqlOf<F | B, S>): Fragment => {
    const { field, nullPolicy } = this;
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
    const keyedRows = this.#keyed(input, row, sql, true);
    const values = sql.collect(
      sql.sql`${r}."value"`,
      sql.sql`${g}."score" DESC, ${r}."value"`,
    );
    const collapse = sql.collapse(
      this.#over === undefined
        ? { field, nullPolicy, values }
        : { field, nullPolicy, values, over: sql.sql`max(${r}."collapse")` },
    );
    // A group is numbered within its query, so the group score joins back on
    // equal numbers: a join on the value itself must match a null to a null,
    // and Postgres runs such a join (`IS NOT DISTINCT FROM`) as a nested loop.
    return sql.with(
      [
        [keyed, keyedRows],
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
        SELECT ${k}."query", ${k}."group", ${this.groupScore.aggregate(sql.score(k), sql)} AS "score"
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

  /**
   * The members of `hits`: each row of a group with the head of the group,
   * the row ranked first as `heads` ranks it. Over another grouping, a row
   * is a head of the level below, and each hit under it is a member of the
   * head of its group here, with the score of the hit.
   */
  readonly members = (
    hits: Fragment,
    sql: GroupingSqlOf<F | B, S>,
  ): Fragment => {
    const input = this.#over?.heads(hits, sql) ?? hits;
    const [row, keyed, led, k, l, b] = [
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
    ];
    // A ROWS frame: SQL Server caps the ORDER BY of the default RANGE frame
    // at 900 bytes, and an id alone can take 900.
    const relations: readonly (readonly [
      name: Fragment,
      relation: Fragment,
    ])[] = [
      [keyed, this.#keyed(input, row, sql, false)],
      [
        led,
        sql.sql`
        SELECT ${k}."query", ${k}."id", ${k}."score", FIRST_VALUE(${k}."id") OVER (PARTITION BY ${k}."query", ${k}."value", ${k}."alone" ORDER BY ${k}."score" DESC, ${k}."id" ROWS UNBOUNDED PRECEDING) AS "head"
        FROM ${keyed} ${k}
      `,
      ],
    ];
    return this.#over === undefined
      ? sql.with(
          relations,
          sql.sql`
      SELECT DISTINCT ${l}."query" AS "query", ${l}."head" AS "head", ${l}."id" AS "id", ${l}."score" AS "score"
      FROM ${led} ${l}`,
        )
      : sql.with(
          relations,
          sql.sql`
      SELECT DISTINCT ${l}."query" AS "query", ${l}."head" AS "head", ${sql.id(b)} AS "id", ${sql.score(b)} AS "score"
      FROM ${led} ${l} JOIN (${this.#over.members(hits, sql)}) ${b} ON ${sql.query(b)} = ${l}."query" AND ${sql.head(b)} = ${l}."id"`,
        );
  };

  /**
   * A row for each row `row` of `input` and each of its values, with `"alone"`,
   * the id of a row without a value under the null policy `'expand'`, and
   * the `"collapse"` of a head of the level below when `below` asks.
   */
  #keyed(
    input: Fragment,
    row: Fragment,
    sql: GroupingSqlOf<F | B, S>,
    below: boolean,
  ): Fragment {
    const { join, value } = sql.values(row, this.field);
    const alone =
      this.nullPolicy === 'expand'
        ? sql.sql`CASE WHEN ${value} IS NULL THEN ${sql.id(row)} END`
        : sql.sql`NULL`;
    const collapse =
      below && this.#over !== undefined
        ? sql.sql`, ${sql.collapseOf(row)} AS "collapse"`
        : sql.sql``;
    return sql.sql`
        SELECT ${sql.query(row)} AS "query", ${sql.id(row)} AS "id", ${sql.score(row)} AS "score", ${value} AS "value", ${alone} AS "alone"${collapse}
        FROM (${input}) ${row} ${join}
      `;
  }
}

/** The members shape of an `InnerHits` of `size` `Z`: the total only for 0, both shapes for a size that the type does not know. */
export type MembersShapeOf<Z extends number> = Z extends 0
  ? 'total'
  : number extends Z
    ? MembersShape
    : 'hits';

/** The members shape of the size of an `InnerHits`. An overload, because TypeScript does not resolve `MembersShapeOf` for a `Z` it does not know yet. */
function shapeOfSize<Z extends number>(size: number): MembersShapeOf<Z>;
function shapeOfSize(size: number): MembersShape {
  return size === 0 ? 'total' : 'hits';
}

/** The options of an InnerHits. */
export type InnerHitsOptions<
  F extends string,
  S extends ScoreScale,
  K extends LevelKeys,
  B extends string,
  Z extends number,
> = {
  /** The grouping whose heads get members. */
  readonly over: GroupingBelow<B, S, K>;
  /** The most members a head gives, 3 when absent (Elasticsearch); 0 gives their total only, as Solr's `expand.rows=0`. */
  readonly size?: Z;
  /**
   * Elasticsearch's second-level collapse: one member for each value of a
   * field, the best, and none for a value of the head's own.
   */
  readonly collapse?: CollapseLevel<F>;
};

/**
 * The members of each head (Elasticsearch's `inner_hits`, Solr's expand): a
 * decorator over a grouping, `over`, whose heads it keeps. The members of a
 * head are the hits of every group it stands for, through every level of a
 * chain, without the head itself, best first, a tie to the smaller id, at
 * most `size` (3 when absent), with their `total`. `collapse` keeps the best
 * member of each value of its field, and none of a value the head has, as
 * Elasticsearch's second-level collapse; the total counts every member
 * before that collapse, as Elasticsearch and Solr count the group. `size:
 * 0` gives the total only, and its head has no `hits` by type. Elasticsearch
 * runs inner hits as a phase after the collapse; so does the retriever: it
 * cuts the heads to `topK`, then reads the members of those only, in the same
 * statement. It holds no passage type: an engine retriever checks the field
 * of `collapse` against its passages. `F` is that field, `S` the scale it
 * takes, `K` the fields the heads of `over` carry, `B` the fields `over`
 * reads, and `Z` the size.
 */
export class InnerHits<
  const F extends string = never,
  S extends ScoreScale = ScoreScale,
  K extends LevelKeys = LevelKeys,
  B extends string = never,
  const Z extends number = 3,
> {
  readonly #over: GroupingBelow<B, S, K>;
  readonly #size: number;
  readonly #collapse: CollapseLevel<F> | undefined;

  /** What its heads carry: the keys of `over`, and its members. */
  readonly keys: K & { readonly innerHits: MembersShapeOf<Z> };

  constructor(options: InnerHitsOptions<F, S, K, B, Z>) {
    const size = options.size ?? 3;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new RangeError(
        `The size of inner hits is a whole number from 0, not ${String(size)}`,
      );
    }
    this.#over = options.over;
    this.#size = size;
    this.#collapse = options.collapse;
    this.keys = { ...options.over.keys, innerHits: shapeOfSize<Z>(size) };
  }

  /** The heads of `over`. */
  readonly heads = (hits: Fragment, sql: GroupingSqlOf<B, S>): Fragment =>
    this.#over.heads(hits, sql);

  /** The members of `over`. */
  readonly members = (hits: Fragment, sql: GroupingSqlOf<B, S>): Fragment =>
    this.#over.members(hits, sql);

  /**
   * The heads `heads` with their `"innerHits"`, and a row for each member
   * they give, over the members of `over` that fall in their groups.
   */
  readonly innerHits = (
    hits: Fragment,
    heads: Fragment,
    sql: GroupingSqlOf<B | F, S>,
  ): Fragment => {
    const [given, all, picked, counted, kept, ranked, shown, m, t, x, c, s] = [
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
    ];
    // The total counts every member before the collapse of the members, as
    // Elasticsearch's inner hits count the documents of the group and Solr's
    // expand gives the group's numFound.
    const relations: (readonly [name: Fragment, relation: Fragment])[] = [
      [given, heads],
      [all, this.#over.members(hits, sql)],
      [
        picked,
        sql.sql`
        SELECT ${sql.query(m)} AS "query", ${sql.head(m)} AS "head", ${sql.id(m)} AS "id", ${sql.score(m)} AS "score"
        FROM ${all} ${m} JOIN ${given} ${t} ON ${sql.query(t)} = ${sql.query(m)} AND ${sql.id(t)} = ${sql.head(m)}
        WHERE ${sql.id(m)} <> ${sql.head(m)}
      `,
      ],
      [
        counted,
        sql.sql`
        SELECT ${x}."query", ${x}."head", count(*) AS "total"
        FROM ${picked} ${x}
        GROUP BY ${x}."query", ${x}."head"
      `,
      ],
    ];
    const total = sql.sql`coalesce(${c}."total", 0)`;
    const totalOf = sql.sql`${given} ${t} LEFT JOIN ${counted} ${c} ON ${c}."query" = ${sql.query(t)} AND ${c}."head" = ${sql.id(t)}`;
    if (this.#size === 0) {
      return sql.with(
        relations,
        sql.sql`
      SELECT ${sql.query(t)} AS "query", ${sql.id(t)} AS "id", ${sql.score(t)} AS "score", ${sql.collapseOf(t)} AS "collapse", ${sql.innerHits({ total })} AS "innerHits"
      FROM ${totalOf}`,
      );
    }
    const members = this.#collapse === undefined ? picked : kept;
    const size = sql.bind(this.#size);
    return sql.with(
      [
        ...relations,
        ...this.#collapsed(given, picked, kept, sql),
        [
          ranked,
          sql.sql`
        SELECT ${x}."query", ${x}."head", ${x}."id", ${x}."score", ROW_NUMBER() OVER (PARTITION BY ${x}."query", ${x}."head" ORDER BY ${x}."score" DESC, ${x}."id") AS "member"
        FROM ${members} ${x}
      `,
        ],
        [
          shown,
          sql.sql`
        SELECT ${x}."query", ${x}."head", ${sql.collect(sql.sql`${x}."id"`, sql.sql`${x}."member"`)} AS "hits"
        FROM ${ranked} ${x}
        WHERE ${x}."member" <= ${size}
        GROUP BY ${x}."query", ${x}."head"
      `,
        ],
      ],
      sql.sql`
      SELECT ${sql.query(t)} AS "query", ${sql.id(t)} AS "id", ${sql.score(t)} AS "score", ${sql.collapseOf(t)} AS "collapse", ${sql.innerHits({ total, hits: sql.sql`${s}."hits"` })} AS "innerHits"
      FROM ${totalOf} LEFT JOIN ${shown} ${s} ON ${s}."query" = ${sql.query(t)} AND ${s}."head" = ${sql.id(t)}
      UNION ALL
      SELECT DISTINCT ${x}."query", ${x}."id", ${x}."score", NULL, NULL
      FROM ${ranked} ${x}
      WHERE ${x}."member" <= ${size}`,
    );
  };

  /**
   * Under `collapse`, the relation `kept`: the best member of each value of
   * its field for each head, without a value of the head's own, a null one
   * too under the null policy `'collapse'`. None without `collapse`.
   */
  #collapsed(
    given: Fragment,
    picked: Fragment,
    kept: Fragment,
    sql: GroupingSqlOf<B | F, S>,
  ): (readonly [name: Fragment, relation: Fragment])[] {
    const collapse = this.#collapse;
    if (collapse === undefined) return [];
    const [keyed, own, best, p, t, k, o, b] = [
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
      sql.alias(),
    ];
    const expand = collapse.nullPolicy === 'expand';
    const member = sql.values(p, collapse.field);
    const head = sql.values(t, collapse.field);
    const alone = (value: Fragment, row: Fragment): Fragment =>
      expand
        ? sql.sql`CASE WHEN ${value} IS NULL THEN ${sql.id(row)} END`
        : sql.sql`NULL`;
    return [
      [
        keyed,
        sql.sql`
        SELECT ${sql.query(p)} AS "query", ${sql.head(p)} AS "head", ${sql.id(p)} AS "id", ${sql.score(p)} AS "score", ${member.value} AS "value", ${alone(member.value, p)} AS "alone"
        FROM ${picked} ${p} ${member.join}
      `,
      ],
      [
        own,
        sql.sql`
        SELECT ${sql.query(t)} AS "query", ${sql.id(t)} AS "head", ${head.value} AS "value", ${alone(head.value, t)} AS "alone"
        FROM ${given} ${t} ${head.join}
      `,
      ],
      [
        best,
        sql.sql`
        SELECT ${k}."query", ${k}."head", ${k}."id", ${k}."score", ROW_NUMBER() OVER (PARTITION BY ${k}."query", ${k}."head", ${k}."value", ${k}."alone" ORDER BY ${k}."score" DESC, ${k}."id") AS "rank"
        FROM ${keyed} ${k}
        WHERE NOT EXISTS (
          SELECT 1 FROM ${own} ${o}
          WHERE ${o}."query" = ${k}."query" AND ${o}."head" = ${k}."head"
            AND (${o}."value" = ${k}."value" OR (${o}."value" IS NULL AND ${k}."value" IS NULL))
            AND (${o}."alone" = ${k}."alone" OR (${o}."alone" IS NULL AND ${k}."alone" IS NULL))
        )
      `,
      ],
      [
        kept,
        sql.sql`
        SELECT DISTINCT ${b}."query", ${b}."head", ${b}."id", ${b}."score"
        FROM ${best} ${b}
        WHERE ${b}."rank" = 1
      `,
      ],
    ];
  }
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

/**
 * The `collapse` of a head: the field, what the passages without a value of
 * it make, the values the head stands for, and the same of the level below. A
 * null value stands for every passage without a value under the null policy
 * `'collapse'`, and for the head alone under `'expand'`.
 */
export type Collapsed<P extends StoredPassage, K extends GroupKeys> = {
  readonly field: K['field'];
  readonly nullPolicy: K['nullPolicy'];
  readonly values: readonly GroupValue<P, K['field']>[];
} & (K extends { readonly over: infer O extends GroupKeys }
  ? { readonly over: Collapsed<P, O> }
  : unknown);

/** What a head carries of its members, by the shape of an `InnerHits`; nothing without one. */
export type InnerHitsOf<
  P extends StoredPassage,
  K extends GroupKeys,
> = K extends { readonly innerHits: infer M extends MembersShape }
  ? HeadMembers<P, M>
  : unknown;

/** The `innerHits` of a head, for each shape of `M`. */
export type HeadMembers<
  P extends StoredPassage,
  M extends MembersShape,
> = M extends 'hits'
  ? {
      readonly innerHits: {
        readonly hits: readonly ScoredPassage<P>[];
        readonly total: number;
      };
    }
  : { readonly innerHits: { readonly total: number } };

/**
 * A head: the item of its search with the score of its group in `score`
 * (ADR 0024), the groups it stands for in `collapse`, and, under an
 * `InnerHits`, its members in `innerHits`: a type for each shape, never an
 * empty list for a total only.
 */
export type Head<
  I extends ScoredPassage<StoredPassage>,
  K extends GroupKeys,
> = Rescored<I> & {
  readonly collapse: Collapsed<I['passage'], K>;
} & InnerHitsOf<I['passage'], K>;

/** The item of an engine retriever: a scored passage without a grouping, a head with one. */
export type ItemOf<
  P extends StoredPassage,
  G extends Grouping<P, never, GroupKeys> | undefined,
> = G extends { readonly keys: infer K extends GroupKeys }
  ? Head<ScoredPassage<P>, K>
  : ScoredPassage<P>;

/** The keys of a grouping with members, of any shape: the heads that `headsWithInnerHits` gives. */
type MemberKeys = GroupKeys & { readonly innerHits: MembersShape };

/**
 * The heads of the rows of an `InnerHits` statement, for each of `queries`
 * queries, in the order of the rows: a row with an `"innerHits"` cell is a
 * head, and its cell names its members, best first, by the ids of the rows
 * without one. `collapse` is the cell of `collapseCell`, which only a head
 * has. `extra` is what the call asks of each passage, such as its vector, on
 * a head and on a member alike. Not exported from the package.
 */
export function headsWithInnerHits<P extends StoredPassage>(
  queries: number,
  rows: readonly {
    readonly query: number;
    readonly passage: P;
    readonly score: number;
    readonly collapse: unknown;
    readonly innerHits: unknown;
    readonly extra: object;
  }[],
): Head<ScoredPassage<P>, MemberKeys>[][] {
  const members = new Map<string, ScoredPassage<P>>();
  const key = (query: number, id: string): string =>
    JSON.stringify([query, id]);
  for (const row of rows) {
    if (row.innerHits !== null) continue;
    members.set(key(row.query, row.passage.id), {
      passage: row.passage,
      score: row.score,
      ...row.extra,
    });
  }
  const lists = Array.from(
    { length: queries },
    (): Head<ScoredPassage<P>, MemberKeys>[] => [],
  );
  for (const row of rows) {
    if (row.innerHits === null) continue;
    const { total, hits } = innerHitsCell(row.innerHits);
    const member = (id: unknown): ScoredPassage<P> => {
      const found = members.get(key(row.query, String(id)));
      if (found !== undefined) return found;
      throw new TypeError(
        `The statement gave no row for the member ${String(id)} of ${row.passage.id}`,
      );
    };
    const head = {
      passage: row.passage,
      score: row.score,
      collapse: collapseCell(row.collapse),
      ...row.extra,
    };
    lists[row.query]?.push(
      hits === undefined
        ? { ...head, innerHits: { total } }
        : { ...head, innerHits: { total, hits: hits.map(member) } },
    );
  }
  return lists;
}

/**
 * The `collapse` of a head, from the JSON text of its cell. The type names no
 * group value, because `GroupKeys` names no field: the grouping that the
 * caller gave names them. Not exported from the package.
 */
export function collapseCell(
  cell: unknown,
): Collapsed<StoredPassage, GroupKeys> {
  const value: unknown = JSON.parse(String(cell));
  if (isCollapse(value)) return value;
  throw new TypeError(
    `A collapse cell is {"field", "nullPolicy", "values", "over"?}, not ${String(cell)}`,
  );
}

function isCollapse(
  value: unknown,
): value is Collapsed<StoredPassage, GroupKeys> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'field' in value &&
    typeof value.field === 'string' &&
    'nullPolicy' in value &&
    (value.nullPolicy === 'collapse' || value.nullPolicy === 'expand') &&
    'values' in value &&
    Array.isArray(value.values) &&
    (!('over' in value) || isCollapse(value.over))
  );
}

function innerHitsCell(cell: unknown): {
  readonly total: number;
  readonly hits?: readonly unknown[];
} {
  const value: unknown = JSON.parse(String(cell));
  if (
    typeof value === 'object' &&
    value !== null &&
    'total' in value &&
    typeof value.total === 'number'
  ) {
    if (!('hits' in value)) return { total: value.total };
    if (Array.isArray(value.hits))
      return { total: value.total, hits: value.hits };
  }
  throw new TypeError(
    `An innerHits cell is {"total", "hits"?}, not ${String(cell)}`,
  );
}
