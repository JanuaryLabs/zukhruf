import type { SqlServerParameter } from '@zukhruf/sql/sqlserver';
import { Vector } from '@zukhruf/vectors';
import { fromSql, sqlType, toSql } from '@zukhruf/vectors/sqlserver';

import type { CheckedRetrieveOptions } from '../count.ts';
import {
  type GroupKeys,
  type Head,
  type SimilarityGrouping,
  collapseCell,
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
import { binary } from './binary.ts';
import { bind } from './bind.ts';
import { dialect } from './dialect.ts';
import { native, render, sqlServerGroupingSql } from './grouping-sql.ts';
import { passage, passageJson } from './passage-row.ts';
import {
  type PassageVectorsRelation,
  type SqlServerPassageVectors,
  relationOf,
} from './sqlserver-passage-vectors.ts';
import type { SqlServerVectorSearch } from './sqlserver-vector-search.ts';

/**
 * The exact search of SQL Server: `VECTOR_DISTANCE` compares the query with
 * every passage vector of its model identity, uses no vector index and runs
 * on every engine with the `VECTOR` type (ADR 0003), as LangChain's SQL Server
 * store and Microsoft.Extensions.VectorData's Flat index kind do. It reads
 * every hit, so it groups them exactly: under a grouping, `topK` counts heads
 * (ADR 0028).
 */
export class ExactSearch<
  M extends Metadata = Metadata,
> implements SqlServerVectorSearch<M, SimilarityGrouping<M>> {
  readonly #relation: PassageVectorsRelation<M>;

  readonly vectors: SqlServerPassageVectors<M>;

  /** A type only, never set: it runs every grouping of similarities. */
  declare readonly groupings?: (grouping: SimilarityGrouping<M>) => void;

  constructor(vectors: SqlServerPassageVectors<M>) {
    this.vectors = vectors;
    this.#relation = relationOf(vectors);
  }

  /** In binary order of their text, as SQLite orders text. */
  async storedIdentities(
    signal: AbortSignal | undefined,
  ): Promise<ModelIdentity[]> {
    const rows = await this.#relation.queryable.query(
      `SELECT DISTINCT v.[model] ${binary} AS [model] FROM ${this.#relation.vectors} v ORDER BY 1`,
      {},
      signal === undefined ? {} : { signal },
    );
    return rows.map(({ model }) => parseModelIdentity(String(model)));
  }

  /**
   * One call for every query vector: the query vectors are one JSON
   * parameter that `OPENJSON` reads, so a batch of any size stays under the
   * 2,100 parameters of SQL Server, and each query runs its own ordered,
   * limited scan through `CROSS APPLY`. The call first parses them into a
   * table variable, which ends with the call: SQL Server evaluates a `CAST`
   * inside the search again for each passage it compares, about 1 ms for
   * 1,536 dimensions. The search compares a query only with the vectors of its
   * own model identity, skips a NULL vector, which would sort first, and breaks
   * a tie of distance by the passage id in binary order. It reads the passage
   * and the vector text of the result only, by id after the cut, since a column
   * beside `TOP` is computed for every row that it sorts.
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
    const parameters: Record<string, SqlServerParameter> = {};
    const queries = bind(
      parameters,
      `[${vectors.map((vector) => toSql(Vector.from(vector))).join(',')}]`,
    );
    const model = bind(parameters, describe(identity));
    const filter = where(dialect, options.filter, parameters);
    const topK = bind(parameters, options.topK);
    // A CAST target cannot be a parameter; sqlType checks the dimensions.
    const type = sqlType(Vector, identity.dimensions);
    const rows = await this.#relation.queryable.query(
      `
      DECLARE @queries TABLE ([query] INT NOT NULL, [vector] ${type} NOT NULL);
      INSERT INTO @queries
      SELECT CONVERT(INT, j.[key]), CAST(j.[value] AS ${type}) FROM OPENJSON(${queries}) j;
      SELECT q.[query], r.[distance], CAST(v.[vector] AS NVARCHAR(MAX)) AS [vector], ${passageJson} AS [passage]
      FROM @queries q CROSS APPLY (
        SELECT TOP (${topK})
          VECTOR_DISTANCE('cosine', v.[vector], q.[vector]) AS [distance],
          p.[id] ${binary} AS [id]
        FROM ${this.#relation.vectors} v JOIN ${this.#relation.passages} p ON p.[id] = v.[id] ${binary}
        WHERE v.[model] = ${model} ${binary} AND v.[vector] IS NOT NULL AND ${filter}
        ORDER BY 1, 2
      ) r
      JOIN ${this.#relation.passages} p ON p.[id] = r.[id] ${binary}
      JOIN ${this.#relation.vectors} v ON v.[id] = p.[id] ${binary} AND v.[model] = ${model} ${binary}
      ORDER BY q.[query], r.[distance], r.[id]`,
      parameters,
      options.signal === undefined ? {} : { signal: options.signal },
    );
    const lists = vectors.map((): ScoredPassage<StoredPassage<M>>[] => []);
    for (const cells of rows) {
      lists[Number(cells['query'])]?.push({
        passage: passage(cells['passage'], this.#relation.metadata),
        score: 1 - Number(cells['distance']),
        ...(options.includeVectors === true
          ? {
              vector: Array.from(
                fromSql(Vector, String(cells['vector'])).values,
              ),
            }
          : {}),
      });
    }
    return lists;
  }

  /**
   * The search under a grouping: the hits of every query vector, each
   * passage's `"query"`, `"id"` and similarity as `"score"`, from a scan of
   * every vector of the identity, grouped into heads, which are ranked for
   * each query, best first, a tie to the smaller id in binary order, and cut
   * to `topK`, in one call. The grouping names the hits more than once, and
   * SQL Server runs them each time, over the query vectors parsed once.
   */
  async #heads(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: SimilarityGrouping<M>,
  ): Promise<Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[][]> {
    const { queryable, passages, vectors: stored, metadata } = this.#relation;
    const parameters: Record<string, SqlServerParameter> = {};
    const queries = bind(
      parameters,
      `[${vectors.map((vector) => toSql(Vector.from(vector))).join(',')}]`,
    );
    const model = bind(parameters, describe(identity));
    const filter = where(dialect, options.filter, parameters);
    // A CAST target cannot be a parameter; sqlType checks the dimensions.
    const type = sqlType(Vector, identity.dimensions);
    const sql = sqlServerGroupingSql(passages, 'similarity');
    const hits = sql.sql`
      SELECT q.[query] AS "query", p.[id] AS "id", 1 - VECTOR_DISTANCE('cosine', v.[vector], q.[vector]) AS "score"
      FROM @queries q CROSS JOIN ${native(stored)} v JOIN ${native(passages)} p ON p.[id] = v.[id] ${native(binary)}
      WHERE v.[model] = ${native(model)} ${native(binary)} AND v.[vector] IS NOT NULL AND ${native(filter)}`;
    const vectorOf = (
      cell: unknown,
    ): { readonly vector?: readonly number[] } =>
      options.includeVectors === true
        ? { vector: Array.from(fromSql(Vector, String(cell)).values) }
        : {};
    const parsed = `
      DECLARE @queries TABLE ([query] INT NOT NULL, [vector] ${type} NOT NULL);
      INSERT INTO @queries
      SELECT CONVERT(INT, j.[key]), CAST(j.[value] AS ${type}) FROM OPENJSON(${queries}) j;
      `;
    if (grouping.innerHits !== undefined) {
      const [matched, top] = [sql.alias(), sql.alias()];
      const text = render(
        sql.with(
          [
            [matched, hits],
            [
              top,
              sql.sql`
        SELECT r.[query], r.[id], r.[score], r.[collapse]
        FROM (
          SELECT h.*, ROW_NUMBER() OVER (PARTITION BY h.[query] ORDER BY h.[score] DESC, h.[id] ${native(binary)}) AS [rank]
          FROM (${grouping.heads(sql.sql`SELECT * FROM ${matched}`, sql)}) h
        ) r
        WHERE r.[rank] <= ${sql.bind(options.topK)}`,
            ],
          ],
          sql.sql`
      SELECT x.[query], x.[score], x.[collapse], x.[innerHits], CAST(v.[vector] AS NVARCHAR(MAX)) AS [vector], ${native(passageJson)} AS [passage]
      FROM (${grouping.innerHits(sql.sql`SELECT * FROM ${matched}`, sql.sql`SELECT * FROM ${top}`, sql)}) x
      JOIN ${native(passages)} p ON p.[id] = x.[id] ${native(binary)}
      JOIN ${native(stored)} v ON v.[id] = p.[id] ${native(binary)} AND v.[model] = ${native(model)} ${native(binary)}
      ORDER BY x.[query], x.[score] DESC, p.[id] ${native(binary)}`,
        ),
        parameters,
      );
      const rows = await queryable.query(
        parsed + text,
        parameters,
        options.signal === undefined ? {} : { signal: options.signal },
      );
      return headsWithInnerHits(
        vectors.length,
        rows.map((cells) => ({
          query: Number(cells['query']),
          passage: passage(cells['passage'], metadata),
          score: Number(cells['score']),
          collapse: cells['collapse'],
          innerHits: cells['innerHits'],
          extra: vectorOf(cells['vector']),
        })),
      );
    }
    const text = render(
      sql.sql`
      SELECT r.[query], r.[score], r.[collapse], CAST(v.[vector] AS NVARCHAR(MAX)) AS [vector], ${native(passageJson)} AS [passage]
      FROM (
        SELECT h.*, ROW_NUMBER() OVER (PARTITION BY h.[query] ORDER BY h.[score] DESC, h.[id] ${native(binary)}) AS [rank]
        FROM (${grouping.heads(hits, sql)}) h
      ) r
      JOIN ${native(passages)} p ON p.[id] = r.[id] ${native(binary)}
      JOIN ${native(stored)} v ON v.[id] = p.[id] ${native(binary)} AND v.[model] = ${native(model)} ${native(binary)}
      WHERE r.[rank] <= ${sql.bind(options.topK)}
      ORDER BY r.[query], r.[rank]`,
      parameters,
    );
    const rows = await queryable.query(
      parsed + text,
      parameters,
      options.signal === undefined ? {} : { signal: options.signal },
    );
    const lists = vectors.map(
      (): Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[] => [],
    );
    for (const cells of rows) {
      lists[Number(cells['query'])]?.push({
        passage: passage(cells['passage'], metadata),
        score: Number(cells['score']),
        collapse: collapseCell(cells['collapse']),
        ...vectorOf(cells['vector']),
      });
    }
    return lists;
  }
}
