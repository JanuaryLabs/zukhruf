import { fromSql, toSql } from 'pgvector';

import type { PostgresParameter } from '@zukhruf/sql/postgres';

import type { CheckedRetrieveOptions } from '../count.ts';
import { type WalkHit, unheaded, walkGroups } from '../group-walk.ts';
import {
  type ApproximateGrouping,
  type GroupKeys,
  type Head,
  collapseCell,
} from '../grouping.ts';
import {
  type ModelIdentity,
  describe,
  parseModelIdentity,
} from '../model-identity.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import { where } from '../sql/where.ts';
import { bind } from './bind.ts';
import { dialect } from './dialect.ts';
import { native, postgresGroupingSql, render } from './grouping-sql.ts';
import { passage, passageJson } from './passage-row.ts';
import {
  type PassageVectorsRelation,
  type PostgresPassageVectors,
  relationOf,
} from './postgres-passage-vectors.ts';
import type { PostgresVectorSearch } from './postgres-vector-search.ts';

/**
 * The approximate search of pgvector: `ORDER BY vector <=> query LIMIT topK`,
 * the form that an HNSW index on the passage vectors serves, so the planner
 * walks the index when it is cheaper than a scan of every vector (ADR 0003,
 * ADR 0028). The walk filters after it finds each vector, with pgvector's
 * iterative index scan, so `topK` passages come back while fewer than
 * `hnsw.max_scan_tuples` vectors (20,000 by default) are visited; past that
 * budget a search gives fewer, with no error. A table without an HNSW index
 * gets the exact search of `PgvectorExactSearch`. Under a grouping it runs
 * Qdrant's best-effort group search, the exclude-seen walk: each step walks
 * the index for the nearest passages of groups it has not headed, so it may
 * miss a group of the exact search, with no error (ADR 0028). It takes one
 * `FieldCollapse` of `MaxScore` (`ApproximateGrouping`); a chain, a sum, an
 * `InnerHits` or a host grouping does not compile with it.
 */
export class HnswSearch<
  M extends Metadata = Metadata,
> implements PostgresVectorSearch<M, ApproximateGrouping<M>> {
  readonly #relation: PassageVectorsRelation<M>;

  readonly vectors: PostgresPassageVectors<M>;

  /** A type only, never set: it runs one collapse of the nearest passage. */
  declare readonly groupings?: (grouping: ApproximateGrouping<M>) => void;

  constructor(vectors: PostgresPassageVectors<M>) {
    this.vectors = vectors;
    this.#relation = relationOf(vectors);
  }

  /** In the byte order of their text, as SQLite orders text. */
  async storedIdentities(
    signal: AbortSignal | undefined,
  ): Promise<ModelIdentity[]> {
    const rows = await this.#relation.queryable.query(
      `SELECT DISTINCT "model" COLLATE "C" AS "model" FROM ${this.#relation.vectors} ORDER BY 1`,
      [],
      signal === undefined ? {} : { signal },
    );
    return rows.map(({ model }) => parseModelIdentity(String(model)));
  }

  /**
   * One SQL query for every query vector: each query runs its own ordered,
   * limited scan through `CROSS JOIN LATERAL`, the form that pgvector's index
   * serves for each row of the queries. It compares a query only with the
   * vectors of its own model identity, and breaks a tie of distance by the
   * passage id, as `VectorSearch` of `@zukhruf/embeddings` does. As in
   * `PgvectorExactSearch`, only the kept rows get their JSON and vector text.
   *
   * An HNSW index gives its nearest vectors before the model filter runs, so
   * a search for an identity of few rows would give fewer than topK. Each row
   * of the materialized queries sets pgvector's `hnsw.iterative_scan` to
   * `strict_order` for the transaction of the statement before the scan of
   * that row starts, so the scan goes on until topK rows pass the filter, in
   * the order of distance that the `LIMIT` of each row cuts (ADR 0003).
   */
  async search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: ApproximateGrouping<M> | undefined,
  ): Promise<
    (
      | ScoredPassage<StoredPassage<M>>
      | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>
    )[][]
  > {
    if (grouping === undefined) return this.#search(vectors, identity, options);
    const found = await walkGroups({
      queries: vectors,
      topK: options.topK,
      step: (vector, seen) =>
        this.#step(vector, seen, identity, options, grouping),
    });
    return this.#heads(found, identity, options, grouping);
  }

  async #search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
  ): Promise<ScoredPassage<StoredPassage<M>>[][]> {
    const parameters: PostgresParameter[] = [];
    const queries = vectors
      .map(
        (vector, index) =>
          `(${index}, ${bind(parameters, toSql([...vector]))}::vector)`,
      )
      .join(', ');
    const model = bind(parameters, describe(identity));
    const row = passageJson(parameters, this.#relation.passages);
    const filter = where(dialect, options.filter, parameters);
    const topK = bind(parameters, options.topK);
    const rows = await this.#relation.queryable.query(
      `
      WITH "queries" AS MATERIALIZED (
        SELECT v."query", v."vector", set_config('hnsw.iterative_scan', 'strict_order', true) AS "scan"
        FROM (VALUES ${queries}) v ("query", "vector")
      )
      SELECT q."query", r."distance", r."vector"::text AS "vector", ${row} AS "passage"
      FROM "queries" q CROSS JOIN LATERAL (
        SELECT p."id", v."vector" <=> q."vector" AS "distance", v."vector"
        FROM ${this.#relation.vectors} v JOIN ${this.#relation.passages} p ON p."id" = v."id"
        WHERE v."model" = ${model} AND ${filter}
        ORDER BY v."vector" <=> q."vector", p."id"::text COLLATE "C"
        LIMIT ${topK}
      ) r
      JOIN ${this.#relation.passages} p ON p."id" = r."id"
      ORDER BY q."query", r."distance", p."id"::text COLLATE "C"`,
      parameters,
      options.signal === undefined ? {} : { signal: options.signal },
    );
    const lists = vectors.map((): ScoredPassage<StoredPassage<M>>[] => []);
    for (const cells of rows) {
      lists[Number(cells['query'])]?.push({
        passage: passage(cells['passage'], this.#relation.metadata),
        score: 1 - Number(cells['distance']),
        ...(options.includeVectors === true
          ? { vector: storedVector(cells['vector']) }
          : {}),
      });
    }
    return lists;
  }

  /**
   * One step of the walk for the query `vector`: the `topK` nearest passages
   * of its identity that pass the filter, are not in `found`, and have a
   * group value that no passage of `found` has, in the order of the walk of
   * the index under `strict_order`, with the number of heads of `found` and
   * them together, which the grouping counts.
   */
  async #step(
    vector: readonly number[],
    found: readonly WalkHit[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: ApproximateGrouping<M>,
  ): Promise<{ readonly hits: readonly WalkHit[]; readonly heads: number }> {
    const { queryable, passages, vectors: stored } = this.#relation;
    const parameters: PostgresParameter[] = [];
    const query = bind(parameters, toSql([...vector]));
    const model = bind(parameters, describe(identity));
    const filter = where(dialect, options.filter, parameters);
    const ids = bind(
      parameters,
      found.map(({ id }) => id),
    );
    const scores = bind(
      parameters,
      found.map(({ score }) => score),
    );
    const topK = bind(parameters, options.topK);
    const sql = postgresGroupingSql(passages, 'similarity');
    const [asked, known, walked] = [sql.alias(), sql.alias(), sql.alias()];
    const text = render(
      sql.sql`
      WITH ${asked} AS MATERIALIZED (
        SELECT ${native(query)}::vector AS "vector", set_config('hnsw.iterative_scan', 'strict_order', true) AS "scan"
      ),
      ${known} AS MATERIALIZED (
        SELECT 0 AS "query", p."id" AS "id", f."score" AS "score"
        FROM unnest(${native(ids)}::text[], ${native(scores)}::float8[]) f ("id", "score") JOIN ${native(passages)} p ON p."id" = f."id"
      ),
      ${walked} AS MATERIALIZED (
        SELECT 0 AS "query", r."id", r."score"
        FROM ${asked} q CROSS JOIN LATERAL (
          SELECT p."id" AS "id", 1 - (v."vector" <=> q."vector") AS "score"
          FROM ${native(stored)} v JOIN ${native(passages)} p ON p."id" = v."id"
          WHERE v."model" = ${native(model)} AND ${native(filter)}
            AND p."id" NOT IN (SELECT k."id" FROM ${known} k)
            AND ${unheaded(grouping, native('p'), sql.sql`SELECT * FROM ${known}`, sql)}
          ORDER BY v."vector" <=> q."vector", p."id"::text COLLATE "C"
          LIMIT ${native(topK)}
        ) r
      )
      SELECT w."id"::text AS "id", w."score", (SELECT count(*) FROM (${grouping.heads(sql.sql`SELECT * FROM ${known} UNION ALL SELECT * FROM ${walked}`, sql)}) h) AS "heads"
      FROM ${walked} w`,
      parameters,
    );
    const rows = await queryable.query(
      text,
      parameters,
      options.signal === undefined ? {} : { signal: options.signal },
    );
    return {
      hits: rows.map((cells) => ({
        id: String(cells['id']),
        score: Number(cells['score']),
      })),
      heads: Number(rows[0]?.['heads'] ?? 0),
    };
  }

  /**
   * The heads of the passages that the walk of each query found, grouped as
   * `PgvectorExactSearch` groups every hit, ranked for each query, best
   * first, a tie to the smaller id in byte order, and cut to `topK`.
   */
  async #heads(
    found: readonly (readonly WalkHit[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: ApproximateGrouping<M>,
  ): Promise<Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[][]> {
    const { queryable, passages, vectors: stored, metadata } = this.#relation;
    const parameters: PostgresParameter[] = [];
    const hits = found.flatMap((list, query) =>
      list.map(({ id, score }) => ({ query, id, score })),
    );
    const queries = bind(
      parameters,
      hits.map(({ query }) => query),
    );
    const ids = bind(
      parameters,
      hits.map(({ id }) => id),
    );
    const scores = bind(
      parameters,
      hits.map(({ score }) => score),
    );
    const model = bind(parameters, describe(identity));
    const row = passageJson(parameters, passages);
    const sql = postgresGroupingSql(passages, 'similarity');
    const [walked, ranked] = [sql.alias(), sql.alias()];
    const text = render(
      sql.sql`
      WITH ${walked} AS MATERIALIZED (
        SELECT f."query", p."id" AS "id", f."score"
        FROM unnest(${native(queries)}::int[], ${native(ids)}::text[], ${native(scores)}::float8[]) f ("query", "id", "score") JOIN ${native(passages)} p ON p."id" = f."id"
      ),
      ${ranked} AS (
        SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r."query" ORDER BY r."score" DESC, r."id"::text COLLATE "C") AS "rank"
        FROM (${grouping.heads(sql.sql`SELECT * FROM ${walked}`, sql)}) r
      )
      SELECT r."query", r."score", r."collapse", v."vector"::text AS "vector", ${native(row)} AS "passage"
      FROM ${ranked} r JOIN ${native(passages)} p ON p."id" = r."id" JOIN ${native(stored)} v ON v."id" = p."id" AND v."model" = ${native(model)}
      WHERE r."rank" <= ${sql.bind(options.topK)}
      ORDER BY r."query", r."rank"`,
      parameters,
    );
    const rows = await queryable.query(
      text,
      parameters,
      options.signal === undefined ? {} : { signal: options.signal },
    );
    const lists = found.map(
      (): Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[] => [],
    );
    for (const cells of rows) {
      lists[Number(cells['query'])]?.push({
        passage: passage(cells['passage'], metadata),
        score: Number(cells['score']),
        collapse: collapseCell(cells['collapse']),
        ...(options.includeVectors === true
          ? { vector: storedVector(cells['vector']) }
          : {}),
      });
    }
    return lists;
  }
}

function storedVector(cell: unknown): number[] {
  const vector = fromSql(String(cell));
  if (Array.isArray(vector)) return vector;
  throw new TypeError(
    `A stored vector is a pgvector vector, not ${String(cell)}`,
  );
}
