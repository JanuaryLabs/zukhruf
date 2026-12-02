import { Vector } from '@zukhruf/vectors';
import { fromSql, sqlType, toSql } from '@zukhruf/vectors/sqlserver';

import { ApproximateSearchUnavailableError } from '../approximate-search-unavailable-error.ts';
import type { CheckedRetrieveOptions } from '../count.ts';
import { type WalkHit, unheaded, walkGroups } from '../group-walk.ts';
import type { ApproximateGrouping, GroupKeys, Head } from '../grouping.ts';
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

// "Incorrect syntax near 'APPROXIMATE'" (102): the engine has no approximate
// search, as SQL Server 2025 RTM-CU11 answers with PREVIEW_FEATURES on or off.
// The parser goes on and fails again near the FOR JSON of the passage (156),
// and mssql throws the last error of a statement with the earlier ones in
// `precedingErrors`, so the search reads every error of its statement. The
// text names the clause, so a syntax error elsewhere in the statement stays
// the error it is.
function refusesApproximate(error: unknown): boolean {
  if (!Error.isError(error)) return false;
  if (
    'number' in error &&
    error.number === 102 &&
    error.message.includes("'APPROXIMATE'")
  )
    return true;
  return (
    'precedingErrors' in error &&
    Array.isArray(error.precedingErrors) &&
    error.precedingErrors.some(refusesApproximate)
  );
}

/**
 * The approximate search of SQL Server: `VECTOR_SEARCH` walks the DiskANN
 * vector index of version 3 on the passage vectors, which must be a base
 * table, and filters while it searches, so `topK` passages come back when
 * `topK` pass the filter (ADR 0026). Azure SQL Database, SQL database in
 * Microsoft Fabric and Azure SQL Managed Instance on the Always-up-to-date
 * policy have that index; on another engine the search rejects with
 * `ApproximateSearchUnavailableError`. Under a grouping it runs Qdrant's
 * best-effort group search, the exclude-seen walk: each step walks the index
 * for the nearest passages of groups it has not headed, so it may miss a
 * group of the exact search, with no error (ADR 0028). It takes one
 * `FieldCollapse` of `MaxScore` (`ApproximateGrouping`); a chain, a sum, an
 * `InnerHits` or a host grouping does not compile with it.
 */
export class ApproximateSearch<
  M extends Metadata = Metadata,
> implements SqlServerVectorSearch<M, ApproximateGrouping<M>> {
  readonly #relation: PassageVectorsRelation<M>;

  readonly vectors: SqlServerPassageVectors<M>;

  /** A type only, never set: it runs one collapse of the nearest passage. */
  declare readonly groupings?: (grouping: ApproximateGrouping<M>) => void;

  constructor(vectors: SqlServerPassageVectors<M>) {
    this.vectors = vectors;
    this.#relation = relationOf(vectors);
  }

  /** In binary order of their text, as SQLite orders text. */
  async storedIdentities(
    signal: AbortSignal | undefined,
  ): Promise<ModelIdentity[]> {
    const rows = await this.#relation.session.query(
      `SELECT DISTINCT v.[model] ${binary} AS [model] FROM ${this.#relation.vectors} v ORDER BY 1`,
      {},
      signal === undefined ? {} : { signal },
    );
    return rows.map(({ model }) => parseModelIdentity(String(model)));
  }

  /**
   * One statement for each query vector, run at once. Each holds its vector
   * in a variable, as `SIMILAR_TO` takes a variable or a column: Azure SQL
   * Database walks the index for such a statement, while one statement for
   * a batch of vectors (`CROSS APPLY` over `OPENJSON`) was an exact scan of
   * every vector in every case measured (backlog #5475, probe P-C). The
   * join, the model identity and the filter stay inside the `TOP`, so the
   * engine filters while it walks. The `ORDER BY` of `TOP … WITH
   * APPROXIMATE` may name only the distance (error 42271), so a tie of
   * distance is broken by the passage id in binary order outside it; a tie
   * at the cut of `topK` may keep another passage than `ExactSearch`. It
   * never sends `FORCE_ANN_ONLY`: the optimizer picks the index or a scan.
   * `VECTOR_SEARCH` gives no NULL vector.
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
    return Promise.all(
      vectors.map((vector) => this.#nearest(vector, identity, options)),
    );
  }

  async #nearest(
    vector: readonly number[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
  ): Promise<ScoredPassage<StoredPassage<M>>[]> {
    const parameters: Record<string, unknown> = {};
    const query = bind(parameters, toSql(Vector.from(vector)));
    const model = bind(parameters, describe(identity));
    const filter = where(dialect, options.filter, parameters);
    const topK = bind(parameters, options.topK);
    // A CAST target cannot be a parameter; sqlType checks the dimensions.
    const type = sqlType(Vector, identity.dimensions);
    let rows: readonly Record<string, unknown>[];
    try {
      rows = await this.#relation.session.query(
        `
        DECLARE @query ${type} = CAST(${query} AS ${type});
        SELECT r.[distance], r.[vector], r.[passage]
        FROM (
          SELECT TOP (${topK}) WITH APPROXIMATE
            s.[distance],
            CAST(v.[vector] AS NVARCHAR(MAX)) AS [vector],
            ${passageJson} AS [passage],
            p.[id] ${binary} AS [id]
          FROM VECTOR_SEARCH(TABLE = ${this.#relation.vectors} AS v, COLUMN = [vector], SIMILAR_TO = @query, METRIC = 'cosine') AS s
          JOIN ${this.#relation.passages} p ON p.[id] = v.[id] ${binary}
          WHERE v.[model] = ${model} ${binary} AND ${filter}
          ORDER BY s.[distance]
        ) r
        ORDER BY r.[distance], r.[id]`,
        parameters,
        options.signal === undefined ? {} : { signal: options.signal },
      );
    } catch (error) {
      if (refusesApproximate(error))
        throw new ApproximateSearchUnavailableError({ cause: error });
      throw error;
    }
    return rows.map((cells) => ({
      passage: passage(cells['passage'], this.#relation.metadata),
      score: 1 - Number(cells['distance']),
      ...(options.includeVectors === true
        ? {
            vector: Array.from(fromSql(Vector, String(cells['vector'])).values),
          }
        : {}),
    }));
  }

  /**
   * One step of the walk for the query `vector`: the `topK` nearest passages
   * of its identity that pass the filter, are not in `found`, and have a
   * group value that no passage of `found` has, with the number of heads of
   * `found` and them together, which the grouping counts. The passages of the
   * step go into a temporary table: SQL Server reads a `WITH` each time a
   * statement names it, and the count names them more than once.
   */
  async #step(
    vector: readonly number[],
    found: readonly WalkHit[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: ApproximateGrouping<M>,
  ): Promise<{ readonly hits: readonly WalkHit[]; readonly heads: number }> {
    const { session, passages, vectors: stored } = this.#relation;
    const parameters: Record<string, unknown> = {};
    const query = bind(parameters, toSql(Vector.from(vector)));
    const model = bind(parameters, describe(identity));
    const filter = where(dialect, options.filter, parameters);
    const seen = bind(parameters, JSON.stringify(found));
    const topK = bind(parameters, options.topK);
    // A CAST target cannot be a parameter; sqlType checks the dimensions.
    const type = sqlType(Vector, identity.dimensions);
    const sql = sqlServerGroupingSql<M, 'similarity'>(passages);
    const known = sql.sql`
        SELECT 0 AS [query], p.[id] AS [id], f.[score] AS [score]
        FROM OPENJSON(${native(seen)}) WITH ([id] NVARCHAR(MAX), [score] FLOAT) f
        JOIN ${native(passages)} p ON p.[id] = f.[id] ${native(binary)}`;
    const [k, w] = [sql.alias(), sql.alias()];
    const walk = render(
      sql.sql`
        SELECT TOP (${native(topK)}) WITH APPROXIMATE
          p.[id] AS [id], 1 - s.[distance] AS [score]
        INTO #walked
        FROM VECTOR_SEARCH(TABLE = ${native(stored)} AS v, COLUMN = [vector], SIMILAR_TO = @query, METRIC = 'cosine') AS s
        JOIN ${native(passages)} p ON p.[id] = v.[id] ${native(binary)}
        WHERE v.[model] = ${native(model)} ${native(binary)} AND ${native(filter)}
          AND p.[id] NOT IN (SELECT ${k}.[id] FROM (${known}) ${k})
          AND ${unheaded(grouping, native('p'), known, sql)}
        ORDER BY s.[distance]`,
      parameters,
    );
    const count = render(
      sql.sql`
        SELECT ${w}.[id], ${w}.[score], (SELECT count(*) FROM (${grouping.heads(sql.sql`${known} UNION ALL SELECT 0, ${w}.[id], ${w}.[score] FROM #walked ${w}`, sql)}) h) AS [heads]
        FROM #walked ${w}`,
      parameters,
    );
    let rows: readonly Record<string, unknown>[];
    try {
      rows = await session.query(
        `
        DECLARE @query ${type} = CAST(${query} AS ${type});
        DROP TABLE IF EXISTS #walked;
        ${walk};
        ${count};
        DROP TABLE #walked;`,
        parameters,
        options.signal === undefined ? {} : { signal: options.signal },
      );
    } catch (error) {
      if (refusesApproximate(error))
        throw new ApproximateSearchUnavailableError({ cause: error });
      throw error;
    }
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
   * `ExactSearch` groups every hit, ranked for each query, best first, a tie
   * to the smaller id in binary order, and cut to `topK`, in one statement.
   */
  async #heads(
    found: readonly (readonly WalkHit[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: ApproximateGrouping<M>,
  ): Promise<Head<ScoredPassage<StoredPassage<M>>, GroupKeys>[][]> {
    const { session, passages, vectors: stored, metadata } = this.#relation;
    const parameters: Record<string, unknown> = {};
    const hits = bind(
      parameters,
      JSON.stringify(
        found.flatMap((list, query) =>
          list.map(({ id, score }) => ({ query, id, score })),
        ),
      ),
    );
    const model = bind(parameters, describe(identity));
    const sql = sqlServerGroupingSql<M, 'similarity'>(passages);
    const walked = sql.alias();
    const text = render(
      sql.with(
        [
          [
            walked,
            sql.sql`
        SELECT f.[query] AS [query], p.[id] AS [id], f.[score] AS [score]
        FROM OPENJSON(${native(hits)}) WITH ([query] INT, [id] NVARCHAR(MAX), [score] FLOAT) f
        JOIN ${native(passages)} p ON p.[id] = f.[id] ${native(binary)}`,
          ],
        ],
        sql.sql`
      SELECT r.[query], r.[score], r.[collapse], CAST(v.[vector] AS NVARCHAR(MAX)) AS [vector], ${native(passageJson)} AS [passage]
      FROM (
        SELECT h.*, ROW_NUMBER() OVER (PARTITION BY h.[query] ORDER BY h.[score] DESC, h.[id] ${native(binary)}) AS [rank]
        FROM (${grouping.heads(sql.sql`SELECT * FROM ${walked}`, sql)}) h
      ) r
      JOIN ${native(passages)} p ON p.[id] = r.[id] ${native(binary)}
      JOIN ${native(stored)} v ON v.[id] = p.[id] ${native(binary)} AND v.[model] = ${native(model)} ${native(binary)}
      WHERE r.[rank] <= ${sql.bind(options.topK)}
      ORDER BY r.[query], r.[rank]`,
      ),
      parameters,
    );
    const rows = await session.query(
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
        collapse: JSON.parse(String(cells['collapse'])),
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
}
