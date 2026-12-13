import type { SQLInputValue } from 'node:sqlite';

import { Vector } from '@zukhruf/vectors';
import { fromSql, toSql } from '@zukhruf/vectors/sqlite';

import type { CheckedRetrieveOptions } from '../count.ts';
import {
  type GroupKeys,
  type Head,
  type SimilarityGrouping,
  headsWithInnerHits,
} from '../grouping.ts';
import {
  type ModelIdentity,
  describe,
  parseModelIdentity,
} from '../model-identity.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import { where } from '../sql/where.ts';
import { dialect } from './dialect.ts';
import { native, render, sqliteGroupingSql } from './grouping-sql.ts';
import { passageRows } from './passage-rows.ts';
import {
  type PassageVectorsRelation,
  type SqlitePassageVectors,
  relationOf,
} from './sqlite-passage-vectors.ts';
import type { SqliteVectorSearch } from './sqlite-vector-search.ts';
import { blob } from './vector-blob.ts';

/**
 * The exact search in the SQL of SQLite: `vec_distance_cosine` compares the
 * query with every passage vector of its model identity (ADR 0003). The host
 * registers that function: it loads sqlite-vec, or calls `install()` of
 * `@zukhruf/vectors/sqlite`. It reads every hit, so it groups them exactly:
 * under a grouping, `topK` counts heads (ADR 0028).
 */
export class SqliteExactSearch<
  M extends Metadata = Metadata,
> implements SqliteVectorSearch<M, SimilarityGrouping<M>> {
  readonly #relation: PassageVectorsRelation<M>;

  readonly vectors: SqlitePassageVectors<M>;

  /** A type only, never set: it runs every grouping of similarities. */
  declare readonly groupings?: (grouping: SimilarityGrouping<M>) => void;

  constructor(vectors: SqlitePassageVectors<M>) {
    this.vectors = vectors;
    this.#relation = relationOf(vectors);
  }

  /** In the order of their text. */
  async storedIdentities(): Promise<ModelIdentity[]> {
    return this.#relation.database
      .prepare(
        `SELECT DISTINCT "model" FROM ${this.#relation.vectors} ORDER BY "model"`,
      )
      .all()
      .map(({ model }) => parseModelIdentity(String(model)));
  }

  async search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: SimilarityGrouping<M> | undefined,
  ): Promise<
    (
      | ScoredPassage<StoredPassage<M>>
      | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
    )[][]
  > {
    return grouping === undefined
      ? this.#search(vectors, identity, options)
      : this.#heads(vectors, identity, options, grouping);
  }

  /**
   * One SQL query for every query vector. It compares a query only with the
   * vectors of its own model identity, and breaks a tie of distance by the
   * passage id, as `VectorSearch` of `@zukhruf/embeddings` does. Each query
   * vector is cut to `topK` by `ORDER BY ... LIMIT`, not ranked over every
   * row, and the vector BLOB is read for the kept rows only (#8087). The cut
   * comes after the join on the passages, which the filter needs, and which
   * drops a vector whose passage is gone: nothing ties a vector to its
   * passage in the contract.
   */
  #search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
  ): ScoredPassage<StoredPassage<M>>[][] {
    const { database, passages, vectors: stored, metadata } = this.#relation;
    const model = describe(identity);
    const parameters: SQLInputValue[] = [];
    const top = vectors
      .map((vector, index) => {
        parameters.push(index, toSql(Vector.from(vector)), model);
        const filter = where(dialect, options.filter, parameters);
        parameters.push(options.topK);
        return `SELECT * FROM (
          SELECT ? AS "query", v."id", vec_distance_cosine(v."vector", ?) AS "distance"
          FROM ${stored} v JOIN ${passages} p ON p."id" = v."id"
          WHERE v."model" = ? AND ${filter}
          ORDER BY "distance", v."id" LIMIT ?
        )`;
      })
      .join(' UNION ALL ');
    parameters.push(model);
    const statement = database.prepare(`
      WITH "top" AS (${top})
      SELECT t."query", t."distance", v."vector", p.*
      FROM "top" t JOIN ${passages} p ON p."id" = t."id" JOIN ${stored} v ON v."id" = t."id" AND v."model" = ?
      ORDER BY t."query", t."distance", t."id"`);
    const rows = passageRows(statement, 3, parameters, metadata);
    const lists = vectors.map((): ScoredPassage<StoredPassage<M>>[] => []);
    for (const {
      cells: [query, distance, vector],
      passage,
    } of rows) {
      lists[Number(query)]?.push({
        passage,
        score: 1 - Number(distance),
        ...(options.includeVectors === true
          ? { vector: Array.from(fromSql(Vector, blob(vector)).values) }
          : {}),
      });
    }
    return lists;
  }

  /**
   * The search under a grouping: the hits of every query vector, each
   * passage's `"query"`, `"id"` and similarity as `"score"`, grouped into
   * heads, which are ranked for each query, best first, a tie to the
   * smaller id, and cut to `topK`, in one statement.
   */
  #heads(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: SimilarityGrouping<M>,
  ): Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[][] {
    const { database, metadata } = this.#relation;
    const sql = sqliteGroupingSql<M, 'similarity'>(this.#relation.passages);
    const queries: SQLInputValue[] = vectors.flatMap((vector, index) => [
      index,
      toSql(Vector.from(vector)),
    ]);
    const filterParameters: SQLInputValue[] = [];
    const filter = where(dialect, options.filter, filterParameters);
    const [hits, ranked] = [sql.alias(), sql.alias()];
    const passages = native(this.#relation.passages);
    const stored = native(this.#relation.vectors);
    const model = sql.bind(describe(identity));
    const vectorOf = (
      vector: unknown,
    ): { readonly vector?: readonly number[] } =>
      options.includeVectors === true
        ? { vector: Array.from(fromSql(Vector, blob(vector)).values) }
        : {};
    if (grouping.innerHits !== undefined) {
      const top = sql.alias();
      const { text, parameters } = render(sql.sql`
      WITH "queries" ("query", "vector") AS (${native(`VALUES ${vectors.map(() => '(?, ?)').join(', ')}`, queries)}),
      ${hits} AS MATERIALIZED (
        SELECT q."query", v."id", 1 - vec_distance_cosine(v."vector", q."vector") AS "score"
        FROM "queries" q CROSS JOIN ${stored} v JOIN ${passages} p ON p."id" = v."id"
        WHERE v."model" = ${model} AND ${native(filter, filterParameters)}
      ),
      ${ranked} AS (
        SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r."query" ORDER BY r."score" DESC, r."id") AS "rank"
        FROM (${grouping.heads(sql.sql`SELECT * FROM ${hits}`, sql)}) r
      ),
      ${top} AS MATERIALIZED (
        SELECT r."query", r."id", r."score", r."collapse" FROM ${ranked} r WHERE r."rank" <= ${sql.bind(options.topK)}
      )
      SELECT x."query", x."score", x."collapse", x."innerHits", v."vector", p.*
      FROM (${grouping.innerHits(sql.sql`SELECT * FROM ${hits}`, sql.sql`SELECT * FROM ${top}`, sql)}) x
      JOIN ${passages} p ON p."id" = x."id" JOIN ${stored} v ON v."id" = x."id" AND v."model" = ${model}
      ORDER BY x."query", x."score" DESC, x."id"`);
      return headsWithInnerHits(
        vectors.length,
        passageRows(database.prepare(text), 5, parameters, metadata).map(
          ({
            cells: [query, score, collapse, innerHits, vector],
            passage,
          }) => ({
            query: Number(query),
            passage,
            score: Number(score),
            collapse: JSON.parse(String(collapse)),
            innerHits,
            extra: vectorOf(vector),
          }),
        ),
      );
    }
    const { text, parameters } = render(sql.sql`
      WITH "queries" ("query", "vector") AS (${native(`VALUES ${vectors.map(() => '(?, ?)').join(', ')}`, queries)}),
      ${hits} AS MATERIALIZED (
        SELECT q."query", v."id", 1 - vec_distance_cosine(v."vector", q."vector") AS "score"
        FROM "queries" q CROSS JOIN ${stored} v JOIN ${passages} p ON p."id" = v."id"
        WHERE v."model" = ${model} AND ${native(filter, filterParameters)}
      ),
      ${ranked} AS (
        SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r."query" ORDER BY r."score" DESC, r."id") AS "rank"
        FROM (${grouping.heads(sql.sql`SELECT * FROM ${hits}`, sql)}) r
      )
      SELECT r."query", r."score", r."collapse", v."vector", p.*
      FROM ${ranked} r JOIN ${passages} p ON p."id" = r."id" JOIN ${stored} v ON v."id" = r."id" AND v."model" = ${model}
      WHERE r."rank" <= ${sql.bind(options.topK)}
      ORDER BY r."query", r."rank"`);
    const rows = passageRows(database.prepare(text), 4, parameters, metadata);
    const lists = vectors.map(
      (): Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[] => [],
    );
    for (const {
      cells: [query, score, collapse, vector],
      passage,
    } of rows) {
      lists[Number(query)]?.push({
        passage,
        score: Number(score),
        collapse: JSON.parse(String(collapse)),
        ...vectorOf(vector),
      });
    }
    return lists;
  }
}
