import { fromSql, toSql } from 'pgvector';

import type { CheckedRetrieveOptions } from '../count.ts';
import type { GroupKeys, Head } from '../grouping.ts';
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
import type {
  PostgresVectorSearch,
  SimilarityGrouping,
} from './postgres-vector-search.ts';

/**
 * The exact search of pgvector: `<=>` compares the query with every passage
 * vector of its model identity, so it gives the exact nearest passages also
 * when the passage vectors have an HNSW or IVFFlat index, as the exact search
 * of pgvector's README does ("By default, pgvector performs exact nearest
 * neighbor search, which provides perfect recall"). It reads every hit, so
 * it groups them exactly: under a grouping, `topK` counts heads (ADR 0028).
 */
export class PgvectorExactSearch<
  M extends Metadata = Metadata,
> implements PostgresVectorSearch<M, SimilarityGrouping<M>> {
  readonly #relation: PassageVectorsRelation<M>;

  readonly vectors: PostgresPassageVectors<M>;

  /** A type only, never set: it runs every grouping of similarities. */
  declare readonly groupings?: (grouping: SimilarityGrouping<M>) => void;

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
   * limited scan through `CROSS JOIN LATERAL`. It compares a query only with
   * the vectors of its own model identity, and breaks a tie of distance by
   * the passage id, as `VectorSearch` of `@zukhruf/embeddings` does.
   *
   * A vector index serves only `ORDER BY vector <=> query`, so the scan
   * orders by `(vector <=> query) + 0`, which no index serves, and the
   * planner reads every vector. pgvector's README turns its index off with
   * `SET LOCAL enable_indexscan = off` in a transaction, which a statement of
   * the session cannot hold, and adds `+ 0` to keep Postgres 17 and later
   * from taking an order from where it is not sorted.
   */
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

  async #search(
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
      SELECT q."query", r."distance", r."vector", r."passage"
      FROM (VALUES ${queries}) q ("query", "vector") CROSS JOIN LATERAL (
        SELECT v."vector" <=> q."vector" AS "distance", v."vector"::text AS "vector", ${row} AS "passage", p."id"::text COLLATE "C" AS "id"
        FROM ${this.#relation.vectors} v JOIN ${this.#relation.passages} p ON p."id" = v."id"
        WHERE v."model" = ${model} AND ${filter}
        ORDER BY (v."vector" <=> q."vector") + 0, p."id"::text COLLATE "C"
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

  /**
   * The search under a grouping: the hits of every query vector, each
   * passage's `"query"`, `"id"` and similarity as `"score"`, from a scan of
   * every vector of the identity, grouped into heads, which are ranked for
   * each query, best first, a tie to the smaller id in byte order, and cut to
   * `topK`, in one statement.
   */
  async #heads(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: SimilarityGrouping<M>,
  ): Promise<Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[][]> {
    const { session, passages, vectors: stored, metadata } = this.#relation;
    const parameters: unknown[] = [];
    const queries = vectors
      .map(
        (vector, index) =>
          `(${index}, ${bind(parameters, toSql([...vector]))}::vector)`,
      )
      .join(', ');
    const model = bind(parameters, describe(identity));
    const row = passageJson(parameters, passages);
    const filter = where(dialect, options.filter, parameters);
    const sql = postgresGroupingSql<M, 'similarity'>(passages);
    const [hits, ranked] = [sql.alias(), sql.alias()];
    const text = render(
      sql.sql`
      WITH ${hits} AS MATERIALIZED (
        SELECT q."query", p."id" AS "id", 1 - (v."vector" <=> q."vector") AS "score"
        FROM (VALUES ${native(queries)}) q ("query", "vector") CROSS JOIN ${native(stored)} v JOIN ${native(passages)} p ON p."id" = v."id"
        WHERE v."model" = ${native(model)} AND ${native(filter)}
      ),
      ${ranked} AS (
        SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r."query" ORDER BY r."score" DESC, r."id"::text COLLATE "C") AS "rank"
        FROM (${grouping.heads(sql.sql`SELECT * FROM ${hits}`, sql)}) r
      )
      SELECT r."query", r."score", r."collapse", v."vector"::text AS "vector", ${native(row)} AS "passage"
      FROM ${ranked} r JOIN ${native(passages)} p ON p."id" = r."id" JOIN ${native(stored)} v ON v."id" = p."id" AND v."model" = ${native(model)}
      WHERE r."rank" <= ${sql.bind(options.topK)}
      ORDER BY r."query", r."rank"`,
      parameters,
    );
    const rows = await session.query(
      text,
      parameters,
      options.signal === undefined ? {} : { signal: options.signal },
    );
    const lists = vectors.map(
      (): Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[] => [],
    );
    for (const cells of rows) {
      const asked: { readonly vector?: readonly number[] } =
        options.includeVectors === true
          ? { vector: storedVector(cells['vector']) }
          : {};
      lists[Number(cells['query'])]?.push({
        passage: passage(cells['passage'], metadata),
        score: Number(cells['score']),
        collapse: JSON.parse(String(cells['collapse'])),
        ...asked,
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
