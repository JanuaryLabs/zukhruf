import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import type { EmbeddingModel } from 'ai';

import { Vector } from '@zukhruf/vectors';
import { fromSql, toSql } from '@zukhruf/vectors/sqlite';

import type { BatchRetriever } from '../batch-retriever.ts';
import type { CheckedRetrieveOptions } from '../count.ts';
import type { GroupKeys, Grouping, ItemOf } from '../grouping.ts';
import { IdentityCheckedSearch } from '../identity-checked-search.ts';
import {
  type ModelIdentity,
  describe,
  parseModelIdentity,
} from '../model-identity.ts';
import type { Metadata, StoredPassage } from '../passage.ts';
import type { QueryType } from '../query-bundle.ts';
import type { RetrievalResult } from '../retrieval-result.ts';
import type { RetrieveOptions } from '../retrieve-options.ts';
import type { ScoredPassage } from '../scored-passage.ts';
import { identifier } from '../sql/identifier.ts';
import { where } from '../sql/where.ts';
import { dialect } from './dialect.ts';
import { native, render, sqliteGroupingSql } from './grouping-sql.ts';
import { passageRows } from './passage-rows.ts';
import { type SqlitePassageStore, contractOf } from './sqlite-passage-store.ts';

/**
 * Ranks the passages by the cosine similarity of their vectors to the query,
 * with `vec_distance_cosine` in the SQL of SQLite (ADR 0003). The host
 * registers that function: it loads sqlite-vec, or calls `install()` of
 * `@zukhruf/vectors/sqlite`. It gives the passages with the metadata that its
 * store reads (ADR 0015). The search is exact: it scores every vector of the
 * query's model, so a grouping groups every hit and `topK` counts heads
 * (ADR 0028).
 */
export class SqliteEmbeddingRetriever<
  // `in out M`: TypeScript cannot measure M through the filter's mapped keys,
  // and a class method checks its parameters both ways (ADR 0015).
  in out M extends Metadata = Metadata,
  G extends Grouping<StoredPassage<M>, 'similarity', GroupKeys> | undefined =
    undefined,
> implements BatchRetriever<StoredPassage<M>, ItemOf<StoredPassage<M>, G>> {
  readonly #database: DatabaseSync;
  readonly #passages: string;
  readonly #metadata: (columns: Metadata) => M;
  readonly #vectors: string;
  readonly #grouping: G;
  readonly #retrieval: IdentityCheckedSearch<
    StoredPassage<M>,
    ItemOf<StoredPassage<M>, G>
  >;

  constructor(options: {
    /** The store of the passages, whose connection the search runs on. */
    readonly store: SqlitePassageStore<M>;
    /** The passage vectors, in the database of the store. */
    readonly vectors: string;
    readonly model: EmbeddingModel;
    /** The least score, a cosine similarity from -1 to 1, that a passage keeps: every passage when absent (ADR 0019). */
    readonly scoreThreshold?: number;
    /**
     * Groups the hits into heads, such as a `FieldCollapse`, so `topK`
     * counts heads and each item carries the groups it stands for. A
     * similarity does not add up, so `SumScore` does not compile here (ADR
     * 0028); with a `scoreThreshold`, a head keeps its group's score.
     */
    readonly grouping?: G;
  }) {
    const { database, passages, metadata } = contractOf(options.store);
    this.#database = database;
    this.#passages = passages;
    this.#metadata = metadata;
    this.#vectors = identifier(options.vectors);
    // `grouping` is absent exactly when G is undefined.
    this.#grouping = options.grouping as G;
    this.#retrieval = new IdentityCheckedSearch({
      model: options.model,
      storedIdentities: () => this.#storedIdentities(),
      search: (vectors, identity, retrieveOptions) => {
        const grouping = this.#grouping;
        return grouping === undefined
          ? // Without a grouping the item is a scored passage.
            (this.#search(vectors, identity, retrieveOptions) as ItemOf<
              StoredPassage<M>,
              G
            >[][])
          : this.#heads(vectors, identity, retrieveOptions, grouping);
      },
      scoreThreshold: options.scoreThreshold,
    });
  }

  async retrieve(
    query: QueryType,
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<RetrievalResult<StoredPassage<M>, ItemOf<StoredPassage<M>, G>>> {
    return {
      passages: await this.#retrieval.retrieve(query, options),
      failures: new Map(),
    };
  }

  async retrieveMany(
    queries: readonly QueryType[],
    options: RetrieveOptions<StoredPassage<M>> = {},
  ): Promise<RetrievalResult<StoredPassage<M>, ItemOf<StoredPassage<M>, G>>[]> {
    const lists = await this.#retrieval.retrieveMany(queries, options);
    return lists.map((passages) => ({ passages, failures: new Map() }));
  }

  /** The identities of the stored vectors, in the order of their text. */
  #storedIdentities(): ModelIdentity[] {
    return this.#database
      .prepare(`SELECT DISTINCT "model" FROM ${this.#vectors} ORDER BY "model"`)
      .all()
      .map(({ model }) => parseModelIdentity(String(model)));
  }

  /**
   * One SQL query for every query vector. It compares a query only with the
   * vectors of its own model identity, and breaks a tie of distance by the
   * passage id, as `VectorSearch` of `@zukhruf/embeddings` does.
   */
  #search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
  ): ScoredPassage<StoredPassage<M>>[][] {
    const parameters: SQLInputValue[] = [
      ...vectors.flatMap((vector, index) => [
        index,
        toSql(Vector.from(vector)),
      ]),
      describe(identity),
    ];
    const filter = where(dialect, options.filter, parameters);
    parameters.push(options.topK);
    const statement = this.#database.prepare(`
      WITH "queries" ("query", "vector") AS (VALUES ${vectors.map(() => '(?, ?)').join(', ')}),
      "scored" AS (
        SELECT q."query", v."id", v."vector", vec_distance_cosine(v."vector", q."vector") AS "distance"
        FROM "queries" q CROSS JOIN ${this.#vectors} v JOIN ${this.#passages} p ON p."id" = v."id"
        WHERE v."model" = ? AND ${filter}
      ),
      "ranked" AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY "query" ORDER BY "distance", "id") AS "rank" FROM "scored"
      )
      SELECT r."query", r."distance", r."vector", p.*
      FROM "ranked" r JOIN ${this.#passages} p ON p."id" = r."id"
      WHERE r."rank" <= ?
      ORDER BY r."query", r."rank"`);
    const rows = passageRows(statement, 3, parameters, this.#metadata);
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
    grouping: Grouping<StoredPassage<M>, 'similarity', GroupKeys>,
  ): ItemOf<StoredPassage<M>, G>[][] {
    const sql = sqliteGroupingSql<M>(this.#passages);
    const queries: SQLInputValue[] = vectors.flatMap((vector, index) => [
      index,
      toSql(Vector.from(vector)),
    ]);
    const filterParameters: SQLInputValue[] = [];
    const filter = where(dialect, options.filter, filterParameters);
    const [hits, ranked] = [sql.alias(), sql.alias()];
    const passages = native(this.#passages);
    const stored = native(this.#vectors);
    const model = sql.bind(describe(identity));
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
    const rows = passageRows(
      this.#database.prepare(text),
      4,
      parameters,
      this.#metadata,
    );
    const lists = vectors.map((): ItemOf<StoredPassage<M>, G>[] => []);
    for (const {
      cells: [query, score, collapse, vector],
      passage,
    } of rows) {
      const asked: { readonly vector?: readonly number[] } =
        options.includeVectors === true
          ? { vector: Array.from(fromSql(Vector, blob(vector)).values) }
          : {};
      // The grouping's heads carry the collapse of its keys (ADR 0028).
      lists[Number(query)]?.push({
        passage,
        score: Number(score),
        collapse: JSON.parse(String(collapse)),
        ...asked,
      } as ItemOf<StoredPassage<M>, G>);
    }
    return lists;
  }
}

function blob(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  throw new TypeError(
    `A stored vector is a BLOB of float32 values, not ${String(value)}`,
  );
}
