import { Vector } from '@zukhruf/vectors';
import { fromSql, sqlType, toSql } from '@zukhruf/vectors/sqlserver';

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

/**
 * The exact search of SQL Server: `VECTOR_DISTANCE` compares the query with
 * every passage vector of its model identity, uses no vector index and runs
 * on every engine with the `VECTOR` type (ADR 0003), as LangChain's SQL Server
 * store and Microsoft.Extensions.VectorData's Flat index kind do.
 */
export class ExactSearch<
  M extends Metadata = Metadata,
> implements SqlServerVectorSearch<M> {
  readonly #relation: PassageVectorsRelation<M>;

  readonly vectors: SqlServerPassageVectors<M>;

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
   * One SQL statement for every query vector: the query vectors are one JSON
   * parameter that `OPENJSON` reads, so a batch of any size stays under the
   * 2,100 parameters of SQL Server, and each query runs its own ordered,
   * limited scan through `CROSS APPLY`. It compares a query only with the
   * vectors of its own model identity, skips a NULL vector, which would sort
   * first, and breaks a tie of distance by the passage id in binary order.
   */
  async search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
  ): Promise<ScoredPassage<StoredPassage<M>>[][]> {
    const parameters: Record<string, unknown> = {};
    const queries = bind(
      parameters,
      `[${vectors.map((vector) => toSql(Vector.from(vector))).join(',')}]`,
    );
    const model = bind(parameters, describe(identity));
    const filter = where(dialect, options.filter, parameters);
    const topK = bind(parameters, options.topK);
    // A CAST target cannot be a parameter; sqlType checks the dimensions.
    const type = sqlType(Vector, identity.dimensions);
    const rows = await this.#relation.session.query(
      `
      WITH [queries] AS (
        SELECT CONVERT(INT, j.[key]) AS [query], CAST(j.[value] AS ${type}) AS [vector]
        FROM OPENJSON(${queries}) j
      )
      SELECT q.[query], r.[distance], r.[vector], r.[passage]
      FROM [queries] q CROSS APPLY (
        SELECT TOP (${topK})
          VECTOR_DISTANCE('cosine', v.[vector], q.[vector]) AS [distance],
          CAST(v.[vector] AS NVARCHAR(MAX)) AS [vector],
          ${passageJson} AS [passage],
          p.[id] ${binary} AS [id]
        FROM ${this.#relation.vectors} v JOIN ${this.#relation.passages} p ON p.[id] = v.[id] ${binary}
        WHERE v.[model] = ${model} ${binary} AND v.[vector] IS NOT NULL AND ${filter}
        ORDER BY 1, 4
      ) r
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
}
