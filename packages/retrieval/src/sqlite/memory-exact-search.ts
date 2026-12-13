import type { SQLInputValue } from 'node:sqlite';

import { Vector } from '@zukhruf/vectors';
import { fromSql } from '@zukhruf/vectors/sqlite';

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

/** The vectors of one model identity, read into one array. */
type Loaded = {
  /** The passage id of each row, in the order of the ids. */
  readonly ids: readonly string[];
  /** The row of each passage id. */
  readonly rows: ReadonlyMap<string, number>;
  /** The float32 values of every row, one row after the other. */
  readonly values: Float32Array;
  readonly dimensions: number;
};

/**
 * The exact search in JavaScript: on the first search of a model identity it
 * reads every passage vector of that identity whose passage exists into one
 * `Float32Array`, and each search compares the query with every vector there.
 * It computes the cosine distance as `install()` of `@zukhruf/vectors/sqlite`
 * does, float64 sums over the float32 values in the same order, so the
 * scores and the ranks equal those of `SqliteExactSearch` over `install()`.
 * A tie of distance goes to the smaller id. The vectors stay in memory, about
 * rows x dimensions x 4 bytes. It reads them again when the connection's
 * `PRAGMA data_version` or `total_changes()` changed since the read: the first
 * counts the commits of other connections, the second the changes of this
 * one. A filter runs in SQL and gives the ids that the scan compares; under a
 * grouping, every compared passage and its score go to the grouping SQL of
 * SQLite, so it groups every hit (ADR 0028).
 */
export class MemoryExactSearch<
  M extends Metadata = Metadata,
> implements SqliteVectorSearch<M, SimilarityGrouping<M>> {
  readonly #relation: PassageVectorsRelation<M>;
  /** The vectors of each identity that a search read, by the text of the identity. */
  readonly #loaded = new Map<string, Loaded>();
  /** The `data_version` and `total_changes()` when `#loaded` was read. */
  #version = '';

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
    const loaded = this.#load(identity);
    const candidates = this.#candidates(loaded, identity, options);
    // The query as `toSql` writes it for SQL: float32 values.
    const distances = vectors.map((vector) =>
      cosineDistances(loaded, candidates, Float32Array.from(vector)),
    );
    return grouping === undefined
      ? this.#search(loaded, candidates, distances, options)
      : this.#heads(loaded, candidates, distances, identity, options, grouping);
  }

  /** The vectors of the identity, read again when the database changed. */
  #load(identity: ModelIdentity): Loaded {
    const { database, passages, vectors } = this.#relation;
    const version = database
      .prepare(
        `SELECT (SELECT "data_version" FROM pragma_data_version) AS "version", total_changes() AS "changes"`,
      )
      .get();
    const key = `${String(version?.['version'])}/${String(version?.['changes'])}`;
    if (key !== this.#version) {
      this.#loaded.clear();
      this.#version = key;
    }
    const model = describe(identity);
    const cached = this.#loaded.get(model);
    if (cached !== undefined) return cached;
    const { dimensions } = identity;
    const rows = database
      .prepare(
        `SELECT v."id", v."vector" FROM ${vectors} v JOIN ${passages} p ON p."id" = v."id" WHERE v."model" = ? ORDER BY v."id"`,
      )
      .all(model);
    const values = new Float32Array(rows.length * dimensions);
    const ids = rows.map((row, index) => {
      const id = String(row['id']);
      const vector = blob(row['vector']);
      if (vector.byteLength !== dimensions * 4) {
        throw new RangeError(
          `The stored vector of ${id} has ${vector.byteLength / 4} dimensions, not the ${dimensions} of ${model}`,
        );
      }
      // Little-endian whatever the host's byte order, as install() reads it.
      const view = new DataView(
        vector.buffer,
        vector.byteOffset,
        vector.byteLength,
      );
      const start = index * dimensions;
      for (let offset = 0; offset < dimensions; offset++) {
        values[start + offset] = view.getFloat32(offset * 4, true);
      }
      return id;
    });
    const loaded: Loaded = {
      ids,
      rows: new Map(ids.map((id, index) => [id, index])),
      values,
      dimensions,
    };
    this.#loaded.set(model, loaded);
    return loaded;
  }

  /** The rows that pass the filter, in the order of the ids: every row without one. */
  #candidates(
    loaded: Loaded,
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
  ): Uint32Array {
    if (options.filter === undefined) {
      return Uint32Array.from(loaded.ids, (_, index) => index);
    }
    const { database, passages, vectors } = this.#relation;
    const parameters: SQLInputValue[] = [describe(identity)];
    const filter = where(dialect, options.filter, parameters);
    const rows = database
      .prepare(
        `SELECT v."id" FROM ${vectors} v JOIN ${passages} p ON p."id" = v."id" WHERE v."model" = ? AND ${filter}`,
      )
      .all(...parameters)
      .flatMap(({ id }) => {
        const row = loaded.rows.get(String(id));
        return row === undefined ? [] : [row];
      });
    return Uint32Array.from(rows).sort();
  }

  /** The `topK` nearest candidates of each query, read with their passages. */
  #search(
    loaded: Loaded,
    candidates: Uint32Array,
    distances: readonly Float64Array[],
    options: CheckedRetrieveOptions<StoredPassage<M>>,
  ): ScoredPassage<StoredPassage<M>>[][] {
    const ranked = distances.map((distance) =>
      nearest(candidates, distance, options.topK),
    );
    const passages = this.#passages(
      new Set(ranked.flat().map(({ row }) => loaded.ids[row] ?? '')),
    );
    return ranked.map((hits) =>
      hits.flatMap(({ row, distance }) => {
        const passage = passages.get(loaded.ids[row] ?? '');
        if (passage === undefined) return [];
        return [
          {
            passage,
            // SQLite gives NULL for the distance of a zero vector, NaN here,
            // and `SqliteExactSearch` scores it 1 - Number(null).
            score: Number.isNaN(distance) ? 1 : 1 - distance,
            ...(options.includeVectors === true
              ? {
                  vector: Array.from(
                    loaded.values.subarray(
                      row * loaded.dimensions,
                      (row + 1) * loaded.dimensions,
                    ),
                  ),
                }
              : {}),
          },
        ];
      }),
    );
  }

  /** The passages of the ids, by id. */
  #passages(ids: ReadonlySet<string>): Map<string, StoredPassage<M>> {
    const { database, passages, metadata } = this.#relation;
    const statement = database.prepare(
      `SELECT p.* FROM ${passages} p WHERE p."id" IN (SELECT "value" FROM json_each(?))`,
    );
    return new Map(
      passageRows(statement, 0, [JSON.stringify([...ids])], metadata).map(
        ({ passage }) => [passage.id, passage],
      ),
    );
  }

  /**
   * The search under a grouping: every candidate of every query, its
   * `"query"`, `"id"` and similarity as `"score"`, goes to SQLite as one JSON
   * array, and the statement of `SqliteExactSearch` groups it into heads,
   * ranks them for each query, best first, a tie to the smaller id, and cuts
   * them to `topK`. JSON keeps each float64 score: it writes the shortest
   * text that reads back as the same number.
   */
  #heads(
    loaded: Loaded,
    candidates: Uint32Array,
    distances: readonly Float64Array[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: SimilarityGrouping<M>,
  ): Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[][] {
    const { database, metadata } = this.#relation;
    const sql = sqliteGroupingSql<M, 'similarity'>(this.#relation.passages);
    const scored = JSON.stringify(
      distances.flatMap((distance, query) =>
        Array.from(candidates, (row, index) => [
          query,
          loaded.ids[row],
          // NaN, the distance of a zero vector, is JSON null: SQL NULL, as
          // SQLite gives it.
          1 - (distance[index] ?? Number.NaN),
        ]),
      ),
    );
    const [hits, ranked] = [sql.alias(), sql.alias()];
    const passages = native(this.#relation.passages);
    const stored = native(this.#relation.vectors);
    const model = sql.bind(describe(identity));
    const vectorOfCell = (
      vector: unknown,
    ): { readonly vector?: readonly number[] } =>
      options.includeVectors === true
        ? { vector: Array.from(fromSql(Vector, blob(vector)).values) }
        : {};
    if (grouping.innerHits !== undefined) {
      const top = sql.alias();
      const { text, parameters } = render(sql.sql`
      WITH ${hits} AS MATERIALIZED (
        SELECT j."value" ->> 0 AS "query", j."value" ->> 1 AS "id", CAST(j."value" ->> 2 AS REAL) AS "score"
        FROM json_each(${sql.bind(scored)}) j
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
        distances.length,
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
            extra: vectorOfCell(vector),
          }),
        ),
      );
    }
    const { text, parameters } = render(sql.sql`
      WITH ${hits} AS MATERIALIZED (
        SELECT j."value" ->> 0 AS "query", j."value" ->> 1 AS "id", CAST(j."value" ->> 2 AS REAL) AS "score"
        FROM json_each(${sql.bind(scored)}) j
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
    const lists = distances.map(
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
        ...vectorOfCell(vector),
      });
    }
    return lists;
  }
}

/**
 * The cosine distance of each candidate to the query, as `vec_distance_cosine`
 * of `install()` computes it: float64 sums of the products of the float32
 * values, in the order of the values, so each distance is the same number.
 */
function cosineDistances(
  loaded: Loaded,
  candidates: Uint32Array,
  query: Float32Array,
): Float64Array {
  const { values, dimensions } = loaded;
  const distances = new Float64Array(candidates.length);
  let querySquares = 0;
  for (const value of query) querySquares += value * value;
  const queryLength = Math.sqrt(querySquares);
  for (let index = 0; index < candidates.length; index++) {
    const base = (candidates[index] ?? 0) * dimensions;
    let dot = 0;
    let squares = 0;
    for (let offset = 0; offset < dimensions; offset++) {
      const value = values[base + offset] ?? 0;
      dot += value * (query[offset] ?? 0);
      squares += value * value;
    }
    distances[index] = 1 - dot / (Math.sqrt(squares) * queryLength);
  }
  return distances;
}

/**
 * The `topK` candidates of least distance, then smaller row, which is the
 * smaller id, as `ORDER BY "distance", v."id"`. NaN comes first, as SQLite
 * orders NULL.
 */
function nearest(
  candidates: Uint32Array,
  distances: Float64Array,
  topK: number,
): { readonly row: number; readonly distance: number }[] {
  // A candidate comes before another by its distance; the candidates are in
  // the order of the rows, so a tie keeps the earlier one first.
  const before = (left: number, right: number): boolean =>
    Number.isNaN(left) ? !Number.isNaN(right) : left < right;
  const best: { readonly row: number; readonly distance: number }[] = [];
  for (let index = 0; index < candidates.length; index++) {
    const distance = distances[index] ?? Number.NaN;
    const worst = best.at(-1);
    if (
      best.length >= topK &&
      (worst === undefined || !before(distance, worst.distance))
    ) {
      continue;
    }
    // The first place whose distance is greater: after every equal one.
    let low = 0;
    let high = best.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (before(distance, best[middle]?.distance ?? 0)) high = middle;
      else low = middle + 1;
    }
    best.splice(low, 0, { row: candidates[index] ?? 0, distance });
    if (best.length > topK) best.pop();
  }
  return best;
}
