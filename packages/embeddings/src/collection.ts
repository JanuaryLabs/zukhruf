import type { DatabaseSync } from 'node:sqlite';

import { embedMany, wrapEmbeddingModel } from 'ai';

import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import {
  ModelCacheStore,
  embeddingCacheMiddleware,
} from '@zukhruf/model-middleware';
import { transaction } from '@zukhruf/sqlite-transaction';
import { DimensionMismatchError, UnitVector, Vector } from '@zukhruf/vectors';
import { fromSql, toSql } from '@zukhruf/vectors/sqlite';

import { UnknownDocumentError } from './unknown-document-error.ts';
import { type Neighbour, VectorSearch } from './vector-search.ts';
import { blob } from './vector.ts';

// A document gives the text that the model embeds, or a vector that the
// caller embedded. A document cannot give both.
export type Document =
  | {
      readonly id: string;
      // The text that the model embeds. The caller chooses it.
      readonly text: string;
      readonly vector?: never;
      readonly publishedAt: Date;
    }
  | {
      readonly id: string;
      // The vector of the document, of the model of the other vectors of the
      // collection. The collection stores it as a unit vector and calls no
      // model for it.
      readonly vector: Float32Array;
      readonly text?: never;
      readonly publishedAt: Date;
    };

export type CollectionOptions = {
  // A model object. A model id string goes through the global default
  // provider, so the cache cannot name its provider (docs/adr/0002).
  readonly model: Parameters<typeof wrapEmbeddingModel>[0]['model'];
};

// The table of the embedding cache that a collection embeds through.
const CACHE_TABLE = 'model_cache';

// The documents of a collection. Every row derives from a document of the
// caller and the model, so the database provisions it with rows 'replace': a
// stale table is made again with no rows, and the next upsert of the caller
// fills it again from the cache (docs/adr/0003, docs/adr/0008).
const DOCUMENTS = {
  name: '@zukhruf/embeddings/collection',
  statements: [
    `CREATE TABLE embedding_document (
  id TEXT PRIMARY KEY,
  -- Milliseconds since the Unix epoch.
  published_at INTEGER NOT NULL,
  -- A unit vector of float32 values, in the byte order of the platform.
  vector BLOB NOT NULL
) STRICT`,
    `CREATE INDEX embedding_document_published_at ON embedding_document (published_at)`,
  ],
};

// The embeddings of documents, one vector for each document, in a SQLite
// database. The collection searches its table through a VectorSearch.
export class Collection {
  readonly #root: SqliteDatabase;
  readonly #database: DatabaseSync;
  readonly #model: ReturnType<typeof wrapEmbeddingModel>;
  readonly #search: VectorSearch;

  // Runs no query. Each call provisions the documents first, so a read of a
  // fresh database finds an empty collection; the cache keeps its rows, so an
  // upsert after a new shape of the documents calls the model only for a new
  // text (docs/adr/0008).
  constructor(database: SqliteDatabase, options: CollectionOptions) {
    this.#root = database;
    this.#database = database.connection;
    // The cache in the same database calls the model only for a text that
    // this model did not embed before (docs/adr/0002).
    this.#model = wrapEmbeddingModel({
      model: options.model,
      middleware: embeddingCacheMiddleware({
        store: new ModelCacheStore(database, { table: CACHE_TABLE }),
      }),
    });
    this.#search = new VectorSearch({
      database: this.#database,
      table: 'embedding_document',
    });
  }

  // Embeds the text of each document through the cache, in one call, and
  // stores its vector and publish date. A document with a vector calls no
  // model.
  async upsert(documents: readonly Document[]): Promise<void> {
    this.#provision();
    const texts = documents.flatMap(({ text }) =>
      text === undefined ? [] : [text],
    );
    // embedMany gives one embedding for each text, in their order.
    const embeddings = (
      texts.length === 0
        ? []
        : (await embedMany({ model: this.#model, values: texts })).embeddings
    ).values();
    const rows = documents.map(({ id, vector, publishedAt }) => {
      const values = vector ?? embeddings.next().value;
      if (values === undefined)
        throw new Error(`The model gave no embedding for document ${id}`);
      return {
        id,
        publishedAt,
        vector: UnitVector.normalize(Vector.from(values)),
      };
    });

    transaction(
      this.#database,
      () => {
        const write = this.#database.prepare(
          `INSERT INTO "embedding_document" ("id", "published_at", "vector") VALUES (?, ?, ?)
          ON CONFLICT ("id") DO UPDATE SET "published_at" = excluded."published_at", "vector" = excluded."vector"`,
        );
        for (const { id, publishedAt, vector } of rows)
          write.run(id, publishedAt.getTime(), toSql(vector));
        this.#checkDimension(
          rows.map(({ id }) => id),
          rows.map(({ vector }) => vector),
        );
      },
      { mode: 'immediate' },
    );
  }

  // The neighbours of a document (docs/adr/0005).
  nearest(
    id: string,
    options: { readonly k: number; readonly withinDays: number },
  ): Neighbour[] {
    this.#provision();
    return this.#search.nearest(id, options);
  }

  // The neighbours of each document published from `from` to `to`.
  neighbourGraph(options: {
    readonly from: Date;
    readonly to: Date;
    readonly k: number;
    readonly withinDays: number;
  }): IteratorObject<[string, Neighbour[]]> {
    this.#provision();
    return this.#search.neighbourGraph(options);
  }

  // The cosine similarity of two stored documents.
  similarity(a: string, b: string): number {
    this.#provision();
    return this.#search.similarity(a, b);
  }

  // The similarity of a vector of the caller to each document, or with a date
  // range to each document published from `from` to `to`, the highest first
  // (docs/adr/0006, docs/adr/0007).
  query(
    vector: readonly number[],
    range?: { readonly from: Date; readonly to: Date },
  ): Neighbour[] {
    this.#provision();
    return this.#search.query(vector, range);
  }

  // The stored unit vector of each id, in the order of the ids. One unknown id
  // fails the call (docs/adr/0006).
  fetch(ids: readonly string[]): Map<string, Float32Array> {
    this.#provision();
    const read = this.#database.prepare(
      'SELECT "vector" FROM "embedding_document" WHERE "id" = ?',
    );
    return new Map(
      ids.map((id) => {
        const row = read.get(id);
        if (row === undefined) throw new UnknownDocumentError(id);
        return [id, fromSql(Vector, blob(row.vector)).values];
      }),
    );
  }

  // Removes the documents. An id that the collection does not store is not an
  // error, so a second delete of the same ids does nothing (docs/adr/0006).
  delete(ids: readonly string[]): void {
    this.#provision();
    this.#database
      .prepare(
        'DELETE FROM "embedding_document" WHERE "id" IN (SELECT "value" FROM json_each(?))',
      )
      .run(JSON.stringify(ids));
  }

  // The number of stored documents.
  count(): number {
    this.#provision();
    const row = this.#database
      .prepare('SELECT count(*) AS "count" FROM "embedding_document"')
      .get();
    return Number(row?.count);
  }

  #provision(): void {
    this.#root.provision(DOCUMENTS, { rows: 'replace' });
  }

  // Before the upsert, each stored vector has one dimension. The new vectors
  // must have the dimension of a vector that the upsert did not replace, and
  // of each other.
  #checkDimension(replaced: readonly string[], vectors: readonly Vector[]) {
    const [first] = vectors;
    if (first === undefined) return;
    const kept = this.#database
      .prepare(
        'SELECT length("vector") AS "bytes" FROM "embedding_document" WHERE "id" NOT IN (SELECT "value" FROM json_each(?)) LIMIT 1',
      )
      .get(JSON.stringify(replaced));
    const expected =
      kept === undefined
        ? first.dimensions
        : Number(kept.bytes) / Float32Array.BYTES_PER_ELEMENT;
    for (const vector of vectors)
      if (vector.dimensions !== expected)
        throw new DimensionMismatchError(expected, vector.dimensions);
  }
}
