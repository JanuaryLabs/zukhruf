import { Vector } from '@zukhruf/vectors';
import { fromSql, sqlType, toSql } from '@zukhruf/vectors/sqlserver';

import { ApproximateSearchUnavailableError } from '../approximate-search-unavailable-error.ts';
import type { CheckedRetrieveOptions } from '../count.ts';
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
 * `ApproximateSearchUnavailableError`. It takes no grouping: the walk gives
 * the nearest vectors, not every hit, so a retriever over it does not compile
 * with one (ADR 0028).
 */
export class ApproximateSearch<
  M extends Metadata = Metadata,
> implements SqlServerVectorSearch<M> {
  readonly #relation: PassageVectorsRelation<M>;

  readonly vectors: SqlServerPassageVectors<M>;

  /** A type only, never set: it runs no grouping. */
  declare readonly groupings?: (grouping: never) => void;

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
}
