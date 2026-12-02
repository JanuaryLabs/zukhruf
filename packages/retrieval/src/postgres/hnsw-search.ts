import { fromSql, toSql } from 'pgvector';

import type { CheckedRetrieveOptions } from '../count.ts';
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
 * gets the exact search of `PgvectorExactSearch`. It takes no grouping: the
 * walk gives the nearest vectors, not every hit, so a retriever over it does
 * not compile with one (ADR 0028).
 */
export class HnswSearch<
  M extends Metadata = Metadata,
> implements PostgresVectorSearch<M> {
  readonly #relation: PassageVectorsRelation<M>;

  readonly vectors: PostgresPassageVectors<M>;

  /** A type only, never set: it runs no grouping. */
  declare readonly groupings?: (grouping: never) => void;

  constructor(vectors: PostgresPassageVectors<M>) {
    this.vectors = vectors;
    this.#relation = relationOf(vectors);
  }

  /** In the byte order of their text, as SQLite orders text. */
  async storedIdentities(
    signal: AbortSignal | undefined,
  ): Promise<ModelIdentity[]> {
    const rows = await this.#relation.session.query(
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
   * passage id, as `VectorSearch` of `@zukhruf/embeddings` does.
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
  ): Promise<ScoredPassage<StoredPassage<M>>[][]> {
    const parameters: unknown[] = [];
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
    const rows = await this.#relation.session.query(
      `
      WITH "queries" AS MATERIALIZED (
        SELECT v."query", v."vector", set_config('hnsw.iterative_scan', 'strict_order', true) AS "scan"
        FROM (VALUES ${queries}) v ("query", "vector")
      )
      SELECT q."query", r."distance", r."vector", r."passage"
      FROM "queries" q CROSS JOIN LATERAL (
        SELECT v."vector" <=> q."vector" AS "distance", v."vector"::text AS "vector", ${row} AS "passage", p."id"::text COLLATE "C" AS "id"
        FROM ${this.#relation.vectors} v JOIN ${this.#relation.passages} p ON p."id" = v."id"
        WHERE v."model" = ${model} AND ${filter}
        ORDER BY v."vector" <=> q."vector", p."id"::text COLLATE "C"
        LIMIT ${topK}
      ) r
      ORDER BY q."query", r."distance", r."id"`,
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
}

function storedVector(cell: unknown): number[] {
  const vector = fromSql(String(cell));
  if (Array.isArray(vector)) return vector;
  throw new TypeError(
    `A stored vector is a pgvector vector, not ${String(cell)}`,
  );
}
