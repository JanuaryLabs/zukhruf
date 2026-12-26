import assert from 'node:assert/strict';

import { MockEmbeddingModelV4 } from 'ai/test';
import type pg from 'pg';
import { toSql } from 'pgvector';

import { test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { PostgresRow } from '@zukhruf/sql/postgres';
import { Postgres } from '@zukhruf/testing/postgres';
import { DimensionMismatchError } from '@zukhruf/vectors';

import {
  FieldCollapse,
  type GroupScore,
  type Grouping,
  InnerHits,
  type Metadata,
  ModelMismatchError,
  type QueryType,
  type ScoreScale,
  type StoredPassage,
} from '../index.ts';
import {
  HnswSearch,
  PgvectorEmbeddingRetriever,
  PgvectorExactSearch,
  PostgresPassageStore,
  PostgresPassageVectors,
} from '../postgres.ts';
import {
  v00,
  v05,
  v06,
  v08,
  v10,
  vm05,
  vm06,
  vm08,
} from '../testing/cosines.ts';
import { embeddingModel } from '../testing/embedding-model.ts';
import { ids } from '../testing/ids.ts';
import { members } from '../testing/members.ts';
import { RecordingMetadata } from '../testing/recording-metadata.ts';
import { strings } from '../testing/strings.ts';

type Row = {
  readonly id: string;
  readonly source?: string;
  readonly seq?: number;
  readonly vector: readonly number[];
  readonly model?: string;
  readonly product?: string | null;
  readonly year?: number | null;
  readonly draft?: boolean | null;
};

const server = () =>
  new Postgres({ environment: process.env, image: 'pgvector/pgvector:pg18' });

// The passage contract as elt's Vectorizer writes it: the passages with the
// metadata columns of their source row, and the passage vectors with the
// model identity of each vector. The vector column has no dimensions, so a
// table can hold the vectors of two identities during a refresh. A vector of
// the test is not of length 1: the cosine does not depend on the length, and
// its values stay exact in float32, so each score is exact.
async function contract(pool: pg.Pool, rows: readonly Row[]): Promise<void> {
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE docs_passages (id text PRIMARY KEY, source text NOT NULL, seq integer NOT NULL, start integer NOT NULL, "end" integer NOT NULL, text text NOT NULL, product text, year integer, draft boolean);
    CREATE TABLE docs_passage_vectors (id text PRIMARY KEY REFERENCES docs_passages (id), vector vector NOT NULL, model text NOT NULL);
  `);
  for (const row of rows) {
    const seq = row.seq ?? 0;
    await pool.query(
      'INSERT INTO docs_passages VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [
        row.id,
        row.source ?? `doc-${row.id}`,
        seq,
        seq * 10,
        seq * 10 + 10,
        `text of ${row.id}`,
        row.product ?? null,
        row.year ?? null,
        row.draft ?? null,
      ],
    );
    await pool.query('INSERT INTO docs_passage_vectors VALUES ($1, $2, $3)', [
      row.id,
      toSql([...row.vector]),
      row.model ?? 'test/mini (4 dimensions)',
    ]);
  }
}

// The port over the pg pool of the host.
const queryableOver = (pool: pg.Pool) =>
  new NodePostgresQueryable(pool, globalThis);

test('the passages come best first, each with 1 - <=> as its score, and a tie goes to the smaller id in byte order', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  // `B` sorts before `a` in byte order, as SQLite and JavaScript sort ids,
  // and after it in the en_US collation of the server.
  await contract(pool, [
    { id: 'd', vector: [-1, 0, 0, 0] },
    { id: 'c', vector: [0, 1, 0, 0] },
    { id: 'a', vector: [2, 2, 2, 2] },
    { id: 'B', vector: [1, 1, 1, 1] },
    { id: 'top', vector: [3, 0, 0, 0] },
    { id: 'e', vector: [-1, 1, 1, 1] },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
  });

  // Act
  const results = (await retriever.retrieve('rotate a key')).passages;
  // The cut of topK 2 goes through the tie of B and a.
  const cut = (await retriever.retrieve('rotate a key', { topK: 2 })).passages;

  // Assert
  assert.deepEqual(
    results.map(({ passage, score }) => [passage.id, score]),
    [
      ['top', 1],
      ['B', 0.5],
      ['a', 0.5],
      ['c', 0],
      ['e', -0.5],
      ['d', -1],
    ],
  );
  assert.deepEqual(ids(cut), ['top', 'B']);
  assert.deepEqual(results[0], {
    passage: {
      id: 'top',
      text: 'text of top',
      source: 'doc-top',
      seq: 0,
      start: 0,
      end: 10,
      metadata: { product: null, year: null, draft: null },
    },
    score: 1,
  });
});

test('a call gives 10 passages when it gives no topK, and topK passages when it gives one', async () => {
  // Arrange: passage i is less like the query as i grows.
  await using database = await server().database();
  const pool = database.pool();
  await contract(
    pool,
    Array.from({ length: 12 }, (_, i) => ({
      id: `p${String(i).padStart(2, '0')}`,
      vector: [12 - i, i, 0, 0],
    })),
  );
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ q: [1, 0, 0, 0] }),
  });

  // Act
  const byDefault = (await retriever.retrieve('q')).passages;
  const three = (await retriever.retrieve('q', { topK: 3 })).passages;

  // Assert
  assert.deepEqual(
    ids(byDefault),
    Array.from({ length: 10 }, (_, i) => `p${String(i).padStart(2, '0')}`),
  );
  assert.deepEqual(ids(three), ['p00', 'p01', 'p02']);
});

test('a query model of another provider or model id fails with ModelMismatchError before any model call', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'a', vector: [1, 0, 0, 0] }]);
  const otherModel = embeddingModel(
    { q: [1, 0, 0, 0] },
    { provider: 'test', modelId: 'large' },
  );
  const otherProvider = embeddingModel(
    { q: [1, 0, 0, 0] },
    { provider: 'other', modelId: 'mini' },
  );
  const retriever = (query: MockEmbeddingModelV4 | string) =>
    new PgvectorEmbeddingRetriever({
      search: new PgvectorExactSearch(
        new PostgresPassageVectors({
          store: new PostgresPassageStore({
            queryable: queryableOver(pool),
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: query,
    });

  // Act
  const byModel = retriever(otherModel).retrieve('q');
  const byProvider = retriever(otherProvider).retrieveMany(['q']);
  // A string model id is `provider/model`, as elt names it; the call fails before the gateway.
  const byString = retriever('test/large').retrieve('q');

  // Assert
  // Each rejection is handled from the start: a call that fails while
  // another is awaited would be an unhandled rejection.
  await Promise.all([
    assert.rejects(byModel, (error) => {
      assert.ok(error instanceof ModelMismatchError);
      assert.deepEqual(error.stored, { provider: 'test', modelId: 'mini' });
      assert.deepEqual(error.query, { provider: 'test', modelId: 'large' });
      assert.equal(
        error.message,
        'The query model test/large is not the model of the stored vectors, test/mini',
      );
      return true;
    }),
    assert.rejects(byProvider, (error) => {
      assert.ok(error instanceof ModelMismatchError);
      assert.deepEqual(error.query, { provider: 'other', modelId: 'mini' });
      return true;
    }),
    assert.rejects(byString, (error) => {
      assert.ok(error instanceof ModelMismatchError);
      assert.deepEqual(error.query, { provider: 'test', modelId: 'large' });
      return true;
    }),
  ]);
  assert.equal(otherModel.doEmbedCalls.length, 0);
  assert.equal(otherProvider.doEmbedCalls.length, 0);
});

test('with two stored identities, ModelMismatchError names the first in the byte order of its text', async () => {
  // Arrange: `test/Mini` sorts before `test/large` in byte order, and after
  // it in the en_US collation of the server.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'a', vector: [1, 0], model: 'test/large (2 dimensions)' },
    { id: 'b', vector: [1, 0, 0, 0], model: 'test/Mini (4 dimensions)' },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel(
      { q: [1, 0, 0, 0] },
      { provider: 'other', modelId: 'mini' },
    ),
  });

  // Act
  const result = retriever.retrieve('q');

  // Assert
  await assert.rejects(result, (error) => {
    assert.ok(error instanceof ModelMismatchError);
    assert.deepEqual(error.stored, { provider: 'test', modelId: 'Mini' });
    return true;
  });
});

test('a query vector of other dimensions fails with DimensionMismatchError after the model call, and sends no search', async () => {
  // Arrange: the model has stored vectors of 4 and of 3 dimensions.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'a', vector: [1, 0, 0, 0] },
    { id: 'b', vector: [1, 0, 0], model: 'test/mini (3 dimensions)' },
  ]);
  const query = embeddingModel({ q: [1, 0] });
  const sent: string[] = [];
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: {
            query: (sql, parameters) => {
              sent.push(sql);
              return queryableOver(pool).query(sql, parameters);
            },
          },
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: query,
  });

  // Act
  const result = retriever.retrieve('q');

  // Assert
  // `expected` is the first stored identity of the model in the order of its text.
  await assert.rejects(result, (error) => {
    assert.ok(error instanceof DimensionMismatchError);
    assert.equal(error.expected, 3);
    assert.equal(error.actual, 2);
    return true;
  });
  assert.equal(query.doEmbedCalls.length, 1);
  assert.deepEqual(
    sent.filter((sql) => sql.includes('<=>')),
    [],
  );
});

test('a query compares only with the vectors of its own model identity when the table holds two', async () => {
  // Arrange: elt is in the middle of a refresh to 2 dimensions. pgvector
  // refuses to compare vectors of two dimensions, so a query that reached
  // the old vectors would fail.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'old', vector: [1, 0, 0, 0] },
    { id: 'new-far', vector: [0, 1], model: 'test/mini (2 dimensions)' },
    { id: 'new-near', vector: [1, 0], model: 'test/mini (2 dimensions)' },
    { id: 'other', vector: [1, 0], model: 'test/large (2 dimensions)' },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ q: [1, 0] }),
  });

  // Act
  const results = (await retriever.retrieve('q')).passages;

  // Assert
  assert.deepEqual(ids(results), ['new-near', 'new-far']);
});

test('a stored model that is not a model identity, and a string model id without a provider, fail the call before any model call', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'a', vector: [1, 0, 0, 0], model: 'text-embedding-3-small' },
  ]);
  const query = embeddingModel({ q: [1, 0, 0, 0] });
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: query,
  });

  // Act
  const result = retriever.retrieve('q');
  const withoutProvider = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: 'mini',
  }).retrieve('q');

  // Assert
  // Each rejection is handled from the start: a call that fails while
  // another is awaited would be an unhandled rejection.
  await Promise.all([
    assert.rejects(result, {
      name: 'TypeError',
      message:
        'The stored model "text-embedding-3-small" is not a model identity of the form "provider/model (n dimensions)"',
    }),
    assert.rejects(withoutProvider, {
      name: 'TypeError',
      message: 'The model id "mini" names no provider: write "provider/model"',
    }),
  ]);
  assert.equal(query.doEmbedCalls.length, 0);
});

test('an empty vector table gives no passages and makes no model call', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, []);
  const query = embeddingModel({ q: [1, 0, 0, 0] });
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: query,
  });

  // Act
  const one = (await retriever.retrieve('q')).passages;
  const many = (await retriever.retrieveMany(['q', 'q'])).map(
    ({ passages }) => passages,
  );

  // Assert
  assert.deepEqual(one, []);
  assert.deepEqual(many, [[], []]);
  assert.equal(query.doEmbedCalls.length, 0);
});

test('retrieveMany of no queries gives no lists', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'x', vector: [1, 0, 0, 0] }]);
  const query = embeddingModel({});
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: query,
  });

  // Act
  const lists = (await retriever.retrieveMany([])).map(
    ({ passages }) => passages,
  );

  // Assert
  assert.deepEqual(lists, []);
  assert.equal(query.doEmbedCalls.length, 0);
});

test('includeVectors gives the stored vector of each passage, and no call gives it otherwise', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'a', vector: [3, 0, 0, 0] },
    { id: 'b', vector: [0.5, -0.25, 1, 2] },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ q: [1, 0, 0, 0] }),
  });

  // Act
  const withVectors = (await retriever.retrieve('q', { includeVectors: true }))
    .passages;
  const without = (await retriever.retrieve('q')).passages;
  const [many] = (
    await retriever.retrieveMany(['q'], { includeVectors: true })
  ).map(({ passages }) => passages);

  // Assert
  assert.deepEqual(
    withVectors.map(({ vector }) => vector),
    [
      [3, 0, 0, 0],
      [0.5, -0.25, 1, 2],
    ],
  );
  assert.deepEqual(many, withVectors);
  assert.ok(without.every((result) => !('vector' in result)));
});

test('retrieveMany embeds the queries in one model call, searches them in one SQL statement and gives one list for each query, in the order of the queries', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'x', vector: [1, 0, 0, 0] },
    { id: 'y', vector: [0, 1, 0, 0] },
    { id: 'z', vector: [0, 0, 1, 0] },
  ]);
  const query = embeddingModel({
    'toward y': [0, 2, 1, 0],
    'toward x': [2, 0, 1, 0],
    'toward z': [0, 0, 1, 0],
  });
  const sent: string[] = [];
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: {
            query: (sql, parameters) => {
              sent.push(sql);
              return queryableOver(pool).query(sql, parameters);
            },
          },
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: query,
  });

  // Act
  const lists = (
    await retriever.retrieveMany(['toward y', 'toward x', 'toward z'], {
      topK: 2,
    })
  ).map(({ passages }) => passages);
  const searches = sent.filter((sql) => sql.includes('<=>')).length;
  const one = (await retriever.retrieve('toward x', { topK: 2 })).passages;

  // Assert
  assert.deepEqual(lists.map(ids), [
    ['y', 'z'],
    ['x', 'z'],
    ['z', 'x'],
  ]);
  assert.deepEqual(lists[1], one);
  assert.equal(searches, 1);
  assert.deepEqual(
    query.doEmbedCalls.map(({ values }) => values),
    [['toward y', 'toward x', 'toward z'], ['toward x']],
  );
});

test('the texts of customEmbeddings are embedded in place of query, and two texts search with the mean of their vectors, in retrieve and in each query of retrieveMany', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'x', vector: [1, 0, 0, 0] },
    { id: 'xy', vector: [1, 1, 0, 0] },
    { id: 'y', vector: [0, 1, 0, 0] },
  ]);
  const query = embeddingModel({
    'toward x': [2, 0, 0, 0],
    'toward y': [0, 2, 0, 0],
  });
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: query,
  });

  // Act: the model knows no vector for the query of a bundle.
  const both = {
    query: 'how do I rotate a key?',
    customEmbeddings: ['toward x', 'toward y'],
  } as const;
  const one = (await retriever.retrieve(both)).passages;
  const lists = (
    await retriever.retrieveMany([
      both,
      { query: 'how do I rotate a key?', customEmbeddings: ['toward y'] },
      'toward x',
    ])
  ).map(({ passages }) => passages);

  // Assert: the mean [1, 1, 0, 0] is xy itself; x and y tie at 1 / sqrt(2).
  assert.deepEqual(ids(one), ['xy', 'x', 'y']);
  assert.deepEqual(lists.map(ids), [
    ['xy', 'x', 'y'],
    ['y', 'xy', 'x'],
    ['x', 'xy', 'y'],
  ]);
  assert.deepEqual(
    query.doEmbedCalls.map(({ values }) => values),
    [
      ['toward x', 'toward y'],
      ['toward x', 'toward y', 'toward y', 'toward x'],
    ],
  );
});

test('with an HNSW index, a search for an identity of few of the rows gives topK passages, for one query and a batch, and leaves the session as it was', async () => {
  // Arrange: elt's HNSW index on the vectors of 4,000 passages; 1 in 20 is
  // of the queried identity, spread among the others by angle. The index
  // gives its 40 nearest (hnsw.ef_search) before the model filter, about 2 of
  // them of that identity. The session sets hnsw.iterative_scan to off, not
  // the search's strict_order, whatever pgvector's default is (1.0.0 made it
  // strict_order).
  await using database = await server().database();
  const pool = database.pool();
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE docs_passages (id text PRIMARY KEY, source text NOT NULL, seq integer NOT NULL, start integer NOT NULL, "end" integer NOT NULL, text text NOT NULL);
    CREATE TABLE docs_passage_vectors (id text PRIMARY KEY REFERENCES docs_passages (id), vector vector(4) NOT NULL, model text NOT NULL);
    INSERT INTO docs_passages SELECT 'p' || i, 'doc-' || i, 0, 0, 1, 'x' FROM generate_series(1, 4000) i;
    INSERT INTO docs_passage_vectors
    SELECT 'p' || i, ARRAY[cos(i * 2.399963), sin(i * 2.399963), 0.5, 0]::vector(4),
      CASE WHEN i % 20 = 0 THEN 'test/mini (4 dimensions)' ELSE 'test/other (4 dimensions)' END
    FROM generate_series(1, 4000) i;
    CREATE INDEX docs_passage_vectors_hnsw ON docs_passage_vectors USING hnsw (vector vector_cosine_ops);
    ANALYZE docs_passages, docs_passage_vectors;
  `);
  const client = await pool.connect();
  try {
    await client.query("SET hnsw.iterative_scan = 'off'");
    const retriever = new PgvectorEmbeddingRetriever({
      search: new HnswSearch(
        new PostgresPassageVectors({
          store: new PostgresPassageStore({
            queryable: {
              query: async (sql, parameters) =>
                (await client.query<PostgresRow>(sql, [...parameters])).rows,
            },
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ 'rotate a key': [1, 0, 0.5, 0] }),
    });

    // Act
    const one = (await retriever.retrieve('rotate a key')).passages;
    const batch = (
      await retriever.retrieveMany(['rotate a key', 'rotate a key'])
    ).map(({ passages }) => passages);
    const { rows } = await client.query(
      "SELECT current_setting('hnsw.iterative_scan') AS scan",
    );

    // Assert
    const queried = (list: readonly { passage: { id: string } }[]) =>
      ids(list).filter((id) => Number(id.slice(1)) % 20 === 0).length;
    assert.deepEqual(
      [one, ...batch].map((list) => [list.length, queried(list)]),
      [
        [10, 10],
        [10, 10],
        [10, 10],
      ],
    );
    assert.deepEqual(rows, [{ scan: 'off' }]);
  } finally {
    client.release();
  }
});

test('under HnswSearch, the passages come best first with their score and vector, and a tie goes to the smaller id in byte order, also at the cut of topK, in retrieve and in each query of retrieveMany (#6978)', async () => {
  // Arrange: `B` and `a` tie for x, and `B` sorts before `a` in byte order
  // and after it in the en_US collation of the server.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'y', vector: [0, 1, 0, 0] },
    { id: 'a', vector: [2, 2, 2, 2] },
    { id: 'B', vector: [1, 1, 1, 1] },
    { id: 'x', vector: [3, 0, 0, 0] },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new HnswSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({
      'toward x': [1, 0, 0, 0],
      'toward y': [0, 1, 0, 0],
    }),
  });

  // Act
  const all = (await retriever.retrieve('toward x', { includeVectors: true }))
    .passages;
  const cuts = (
    await retriever.retrieveMany(['toward y', 'toward x'], { topK: 2 })
  ).map(({ passages }) => passages);

  // Assert
  assert.deepEqual(
    all.map(({ passage, score, vector }) => [passage.text, score, vector]),
    [
      ['text of x', 1, [3, 0, 0, 0]],
      ['text of B', 0.5, [1, 1, 1, 1]],
      ['text of a', 0.5, [2, 2, 2, 2]],
      ['text of y', 0, [0, 1, 0, 0]],
    ],
  );
  assert.deepEqual(cuts.map(ids), [
    ['y', 'B'],
    ['x', 'B'],
  ]);
});

test("with an HNSW index, PgvectorExactSearch gives the exact topK, the passages of pgvector's exact search with the index turned off, where HnswSearch past its scan budget gives fewer", async () => {
  // Arrange: elt's HNSW index on the vectors of 4,000 passages; 1 in 20 is
  // of the queried identity, spread among the others by angle. The host's
  // session sets pgvector's hnsw.max_scan_tuples to 1, as a table past the
  // default budget of 20,000 vectors would: a walk of the index then stops
  // after its first 40 vectors (hnsw.ef_search), about 2 of that identity.
  await using database = await server().database();
  const pool = database.pool();
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE docs_passages (id text PRIMARY KEY, source text NOT NULL, seq integer NOT NULL, start integer NOT NULL, "end" integer NOT NULL, text text NOT NULL);
    CREATE TABLE docs_passage_vectors (id text PRIMARY KEY REFERENCES docs_passages (id), vector vector(4) NOT NULL, model text NOT NULL);
    INSERT INTO docs_passages SELECT 'p' || i, 'doc-' || i, 0, 0, 1, 'x' FROM generate_series(1, 4000) i;
    INSERT INTO docs_passage_vectors
    SELECT 'p' || i, ARRAY[cos(i * 2.399963), sin(i * 2.399963), 0.5, 0]::vector(4),
      CASE WHEN i % 20 = 0 THEN 'test/mini (4 dimensions)' ELSE 'test/other (4 dimensions)' END
    FROM generate_series(1, 4000) i;
    CREATE INDEX docs_passage_vectors_hnsw ON docs_passage_vectors USING hnsw (vector vector_cosine_ops);
    ANALYZE docs_passages, docs_passage_vectors;
  `);
  const client = await pool.connect();
  try {
    await client.query('SET hnsw.max_scan_tuples = 1');
    const vectors = new PostgresPassageVectors({
      store: new PostgresPassageStore({
        queryable: {
          query: async (sql, parameters) =>
            (await client.query<PostgresRow>(sql, [...parameters])).rows,
        },
        passages: 'docs_passages',
        metadata: (columns) => columns,
      }),
      table: 'docs_passage_vectors',
    });
    const model = embeddingModel({ 'rotate a key': [1, 0, 0.5, 0] });
    const exact = new PgvectorEmbeddingRetriever({
      search: new PgvectorExactSearch(vectors),
      model,
    });
    const hnsw = new PgvectorEmbeddingRetriever({
      search: new HnswSearch(vectors),
      model,
    });

    // Act
    const exactIds = ids((await exact.retrieve('rotate a key')).passages);
    const hnswIds = ids((await hnsw.retrieve('rotate a key')).passages);

    // Assert: pgvector's README runs an exact search with the index turned
    // off for the transaction.
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_indexscan = off');
    const { rows } = await client.query(
      `SELECT id FROM docs_passage_vectors WHERE model = 'test/mini (4 dimensions)' ORDER BY vector <=> '[1,0,0.5,0]', id COLLATE "C" LIMIT 10`,
    );
    await client.query('COMMIT');
    assert.equal(rows.length, 10);
    assert.deepEqual(
      exactIds,
      rows.map(({ id }) => String(id)),
    );
    assert.ok(hnswIds.length < 10, `HnswSearch gave ${hnswIds.length}`);
  } finally {
    client.release();
  }
});

test('an aborted call rejects with the reason of its signal, before the model call and after it', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'x', vector: [1, 0, 0, 0] }]);
  const before = embeddingModel({ q: [1, 0, 0, 0] });
  const controller = new AbortController();
  // A model that ignores the signal and answers after the abort.
  const during = new MockEmbeddingModelV4({
    provider: 'test',
    modelId: 'mini',
    doEmbed: async () => {
      controller.abort(new Error('the user left'));
      return { embeddings: [[1, 0, 0, 0]], warnings: [] };
    },
  });
  const retriever = (query: MockEmbeddingModelV4) =>
    new PgvectorEmbeddingRetriever({
      search: new PgvectorExactSearch(
        new PostgresPassageVectors({
          store: new PostgresPassageStore({
            queryable: queryableOver(pool),
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: query,
    });
  const reason = new Error('cancelled');

  // Act
  const early = retriever(before).retrieve('q', {
    signal: AbortSignal.abort(reason),
  });
  const late = retriever(during).retrieve('q', {
    signal: controller.signal,
  });

  // Assert
  // Each rejection is handled from the start: a call that fails while
  // another is awaited would be an unhandled rejection.
  await Promise.all([
    assert.rejects(early, (error) => error === reason),
    assert.rejects(late, (error) => error === controller.signal.reason),
  ]);
  assert.equal(before.doEmbedCalls.length, 0);
  assert.equal(during.doEmbedCalls[0]?.abortSignal, controller.signal);
});

test('each filter operator selects the passages it names, on passage fields and on metadata columns, with NULL compared as a value', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    {
      id: 'a',
      source: 'guide',
      seq: 0,
      vector: [1, 0, 0, 0],
      product: 'vault',
      year: 2024,
    },
    {
      id: 'b',
      source: 'guide',
      seq: 1,
      vector: [1, 0, 0, 0],
      product: 'vault',
      year: 2025,
    },
    {
      id: 'c',
      source: 'notes',
      seq: 2,
      vector: [1, 0, 0, 0],
      product: 'boundary',
      year: 2026,
    },
    {
      id: 'd',
      source: 'notes',
      seq: 3,
      vector: [1, 0, 0, 0],
      product: null,
      year: null,
    },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ q: [1, 0, 0, 0] }),
  });
  const filtered = async (filter: Parameters<typeof retriever.retrieve>[1]) =>
    ids((await retriever.retrieve('q', filter)).passages).toSorted();

  // Act
  const results = {
    equal: await filtered({
      filter: { field: 'metadata.product', operator: '==', value: 'vault' },
    }),
    equalNull: await filtered({
      filter: { field: 'metadata.product', operator: '==', value: null },
    }),
    notEqual: await filtered({
      filter: { field: 'metadata.product', operator: '!=', value: 'vault' },
    }),
    greater: await filtered({
      filter: { field: 'metadata.year', operator: '>', value: 2025 },
    }),
    greaterOrEqual: await filtered({
      filter: { field: 'metadata.year', operator: '>=', value: 2025 },
    }),
    less: await filtered({ filter: { field: 'seq', operator: '<', value: 1 } }),
    lessOrEqual: await filtered({
      filter: { field: 'seq', operator: '<=', value: 1 },
    }),
    in: await filtered({
      filter: { field: 'source', operator: 'in', value: ['notes', 'other'] },
    }),
    inEmpty: await filtered({
      filter: { field: 'source', operator: 'in', value: [] },
    }),
    notIn: await filtered({
      filter: {
        field: 'metadata.product',
        operator: 'not in',
        value: ['vault'],
      },
    }),
    notInEmpty: await filtered({
      filter: { field: 'metadata.product', operator: 'not in', value: [] },
    }),
    start: await filtered({
      filter: { field: 'start', operator: '==', value: 20 },
    }),
    end: await filtered({
      filter: { field: 'end', operator: '==', value: 20 },
    }),
  };

  // Assert
  assert.deepEqual(results, {
    equal: ['a', 'b'],
    equalNull: ['d'],
    notEqual: ['c', 'd'],
    greater: ['c'],
    greaterOrEqual: ['b', 'c'],
    less: ['a'],
    lessOrEqual: ['a', 'b'],
    in: ['c', 'd'],
    inEmpty: [],
    notIn: ['c', 'd'],
    notInEmpty: ['a', 'b', 'c', 'd'],
    start: ['c'],
    end: ['b'],
  });
});

test('AND, OR and NOT nest, NOT negates all its conditions, and a boolean value compares with a boolean column', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    {
      id: 'a',
      vector: [1, 0, 0, 0],
      product: 'vault',
      year: 2024,
      draft: true,
    },
    {
      id: 'b',
      vector: [1, 0, 0, 0],
      product: 'vault',
      year: 2026,
      draft: false,
    },
    { id: 'c', vector: [1, 0, 0, 0], product: 'boundary', year: 2026 },
    { id: 'd', vector: [1, 0, 0, 0], product: 'consul', year: 1, draft: true },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ q: [1, 0, 0, 0] }),
  });
  const filtered = async (filter: Parameters<typeof retriever.retrieve>[1]) =>
    ids((await retriever.retrieve('q', filter)).passages).toSorted();

  // Act
  const results = {
    // vault and (2024 or boundary): only a.
    and: await filtered({
      filter: {
        operator: 'AND',
        conditions: [
          { field: 'metadata.product', operator: '==', value: 'vault' },
          {
            operator: 'OR',
            conditions: [
              { field: 'metadata.year', operator: '==', value: 2024 },
              { field: 'metadata.product', operator: '==', value: 'boundary' },
            ],
          },
        ],
      },
    }),
    // not (vault and 2026): every passage but b.
    not: await filtered({
      filter: {
        operator: 'NOT',
        conditions: [
          { field: 'metadata.product', operator: '==', value: 'vault' },
          { field: 'metadata.year', operator: '==', value: 2026 },
        ],
      },
    }),
    or: await filtered({
      filter: {
        operator: 'OR',
        conditions: [
          { field: 'metadata.product', operator: '==', value: 'consul' },
          { field: 'metadata.year', operator: '<', value: 2025 },
        ],
      },
    }),
    true: await filtered({
      filter: { field: 'metadata.draft', operator: '==', value: true },
    }),
    notFalse: await filtered({
      filter: { field: 'metadata.draft', operator: '!=', value: false },
    }),
    emptyAnd: await filtered({ filter: { operator: 'AND', conditions: [] } }),
    emptyOr: await filtered({ filter: { operator: 'OR', conditions: [] } }),
  };

  // Assert
  assert.deepEqual(results, {
    and: ['a'],
    not: ['a', 'c', 'd'],
    or: ['a', 'd'],
    true: ['a', 'd'],
    notFalse: ['a', 'c', 'd'],
    emptyAnd: ['a', 'b', 'c', 'd'],
    emptyOr: [],
  });
});

test('SQL in a filter field stays one column name, and SQL in a filter value stays a value', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'a', vector: [1, 0, 0, 0], product: 'vault' }]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ q: [1, 0, 0, 0] }),
  });

  // Act
  const byValue = (
    await retriever.retrieve('q', {
      filter: {
        field: 'metadata.product',
        operator: '==',
        value: "none' OR 1 = 1 OR product = '",
      },
    })
  ).passages;
  const bySetValue = (
    await retriever.retrieve('q', {
      filter: {
        field: 'metadata.product',
        operator: 'in',
        value: ["x') OR 1 = 1 --"],
      },
    })
  ).passages;
  const byField = retriever.retrieve('q', {
    filter: {
      field: 'metadata.product" IS NOT NULL OR "1',
      operator: '==',
      value: 'none',
    },
  });

  // Assert
  // The engine looks for one column with the whole field as its name.
  await assert.rejects(byField, {
    message: 'column p.product" IS NOT NULL OR "1 does not exist',
  });
  assert.deepEqual(byValue, []);
  assert.deepEqual(bySetValue, []);
});

test('a filter field that is not a passage field or a metadata column, a value SQL cannot hold and an in filter without a list fail the call', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'a', vector: [1, 0, 0, 0] }]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ q: [1, 0, 0, 0] }),
  });

  // Act
  // A caller without the types of the package can pass any field and value,
  // where the types refuse it.
  const byField = retriever.retrieve('q', {
    // @ts-expect-error text is not a filter field
    filter: { field: 'text', operator: '==', value: 'x' },
  });
  const byObject = retriever.retrieve('q', {
    // @ts-expect-error a filter value is not an object
    filter: { field: 'source', operator: '==', value: { id: 'x' } },
  });
  const byValue = retriever.retrieve('q', {
    // @ts-expect-error an in filter takes a list
    filter: { field: 'source', operator: 'not in', value: 'doc-a' },
  });

  // Assert
  // Each rejection is handled from the start: a call that fails while
  // another is awaited would be an unhandled rejection.
  await Promise.all([
    assert.rejects(byField, {
      name: 'TypeError',
      message:
        'The filter field "text" is not source, seq, start, end or metadata.<column>',
    }),
    assert.rejects(byObject, {
      name: 'TypeError',
      message:
        'A filter value is a string, a number, a bigint, a boolean or null, not [object Object]',
    }),
    assert.rejects(byValue, {
      name: 'TypeError',
      message:
        'The value of an "not in" filter on source is an array, not "doc-a"',
    }),
  ]);
});

test('a metadata column keeps its name and value even when it has the name of a cell that the search adds, and a tsvector column is not metadata', async () => {
  // Arrange: names that need quoting, and metadata columns with the names of
  // the cells beside the passage in the search.
  await using database = await server().database();
  const pool = database.pool();
  await pool.query(`
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE "docs ""passages""" (id text PRIMARY KEY, source text, seq integer, start integer, "end" integer, text text, distance text, vector text, passage text, query text, keywords tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED);
    CREATE TABLE "docs vectors" (id text PRIMARY KEY, vector vector NOT NULL, model text NOT NULL);
    INSERT INTO "docs ""passages""" VALUES ('a', 's', 0, 0, 4, 'text', 'far', 'none', 'whole', 'who');
    INSERT INTO "docs vectors" VALUES ('a', '[1,0]', 'test/mini (2 dimensions)');
  `);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs "passages"',
          metadata: (columns) => columns,
        }),
        table: 'docs vectors',
      }),
    ),
    model: embeddingModel({ q: [1, 0] }),
  });

  // Act
  const [result] = (
    await retriever.retrieve('q', {
      filter: { field: 'metadata.distance', operator: '==', value: 'far' },
    })
  ).passages;

  // Assert
  assert.deepEqual(result?.passage.metadata, {
    distance: 'far',
    vector: 'none',
    passage: 'whole',
    query: 'who',
  });
  assert.equal(result.score, 1);
});

test('a store with a schema searches the passages and the passage vectors of that schema, and a store without one finds them through the search_path of the session', async () => {
  // Arrange: the same contract in public, which the search_path finds, and
  // in a second schema, each with passages and vectors of its own.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'public-a', vector: [1, 0, 0, 0] }]);
  await pool.query(`
    CREATE SCHEMA rag;
    CREATE TABLE rag.docs_passages (LIKE public.docs_passages INCLUDING ALL);
    CREATE TABLE rag.docs_passage_vectors (LIKE public.docs_passage_vectors INCLUDING ALL);
    INSERT INTO rag.docs_passages (id, source, seq, start, "end", text) VALUES ('rag-a', 'doc-rag-a', 0, 0, 10, 'text of rag-a');
    INSERT INTO rag.docs_passage_vectors VALUES ('rag-a', '[2,0,0,0]', 'test/mini (4 dimensions)');
  `);
  const retriever = (store: PostgresPassageStore) =>
    new PgvectorEmbeddingRetriever({
      search: new PgvectorExactSearch(
        new PostgresPassageVectors({
          store: store,
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });

  // Act
  const fromSchema = (
    await retriever(
      new PostgresPassageStore({
        queryable: queryableOver(pool),
        schema: 'rag',
        passages: 'docs_passages',
        metadata: (columns) => columns,
      }),
    ).retrieve('q')
  ).passages;
  const fromSearchPath = (
    await retriever(
      new PostgresPassageStore({
        queryable: queryableOver(pool),
        passages: 'docs_passages',
        metadata: (columns) => columns,
      }),
    ).retrieve('q')
  ).passages;

  // Assert
  assert.deepEqual(fromSchema, [
    {
      passage: {
        id: 'rag-a',
        text: 'text of rag-a',
        source: 'doc-rag-a',
        seq: 0,
        start: 0,
        end: 10,
        metadata: { product: null, year: null, draft: null },
      },
      score: 1,
    },
  ]);
  assert.deepEqual(ids(fromSearchPath), ['public-a']);
});

test('two stores on two databases, alive at once, each search the passages of their own session', async () => {
  // Arrange: both stores exist before either retriever, and their rows differ.
  await using first = await server().database();
  await using second = await server().database();
  await contract(first.pool(), [{ id: 'first-a', vector: [1, 0, 0, 0] }]);
  await contract(second.pool(), [{ id: 'second-a', vector: [1, 0, 0, 0] }]);
  const firstStore = new PostgresPassageStore({
    queryable: queryableOver(first.pool()),
    passages: 'docs_passages',
    metadata: (columns) => columns,
  });
  const secondStore = new PostgresPassageStore({
    queryable: queryableOver(second.pool()),
    passages: 'docs_passages',
    metadata: (columns) => columns,
  });
  const retriever = (store: PostgresPassageStore) =>
    new PgvectorEmbeddingRetriever({
      search: new PgvectorExactSearch(
        new PostgresPassageVectors({
          store: store,
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });
  const fromFirst = retriever(firstStore);
  const fromSecond = retriever(secondStore);

  // Act
  const firstResults = (await fromFirst.retrieve('q')).passages;
  const secondResults = (await fromSecond.retrieve('q')).passages;

  // Assert
  assert.deepEqual(ids(firstResults), ['first-a']);
  assert.deepEqual(ids(secondResults), ['second-a']);
});

// A host's metadata: the year and the draft flag of the source row, a
// number and a boolean, and no other column.
const release = ({
  year,
  draft,
}: Metadata): { readonly year: number; readonly draft: boolean } => {
  if (typeof year !== 'number' || typeof draft !== 'boolean') {
    throw new TypeError(
      `A passage has a year and a draft flag, not ${String(year)} and ${String(draft)}`,
    );
  }
  return { year, draft };
};

test('the metadata of each passage is what the metadata of its store reads from the other columns of its row, through get, neighbours, retrieve, retrieveMany and a filter on it', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    {
      id: 'a',
      source: 'guide',
      seq: 0,
      vector: [1, 0, 0, 0],
      year: 2024,
      draft: false,
    },
    {
      id: 'b',
      source: 'guide',
      seq: 1,
      vector: [0, 1, 0, 0],
      product: 'vault',
      year: 2025,
      draft: true,
    },
  ]);
  const metadata = new RecordingMetadata(release);
  const store = new PostgresPassageStore({
    queryable: queryableOver(pool),
    passages: 'docs_passages',
    metadata: metadata.read,
  });
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: store,
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ a: [1, 0, 0, 0], b: [0, 1, 0, 0] }),
  });

  // Act
  const byId = await store.get(['b']);
  const window = await store.neighbours({
    source: 'guide',
    seq: 0,
    windowSize: 1,
  });
  const retrieved = await retriever.retrieve('a', { topK: 1 });
  const many = await retriever.retrieveMany(['a', 'b'], { topK: 1 });
  const filtered = await retriever.retrieve('a', {
    filter: { field: 'metadata.draft', operator: '==', value: true },
  });

  // Assert
  const passages = [
    ...byId.values(),
    ...window,
    ...[retrieved, ...many, filtered].flatMap(({ passages }) =>
      passages.map(({ passage }) => passage),
    ),
  ];
  const a = { year: 2024, draft: false };
  const b = { year: 2025, draft: true };
  assert.deepEqual(
    passages.map(({ id, metadata }) => [id, metadata]),
    [
      ['b', b],
      ['a', a],
      ['b', b],
      ['a', a],
      ['a', a],
      ['b', b],
      ['b', b],
    ],
  );
  assert.ok(passages.every((passage) => metadata.gave(passage.metadata)));
  assert.deepEqual(metadata.columns[0], {
    product: 'vault',
    year: 2025,
    draft: true,
  });
});

test('an error that the metadata of a store throws for a row is the error of each read of that row: get, neighbours, retrieve and retrieveMany reject with it', async () => {
  // Arrange
  const refused = new TypeError('A passage has no draft flag');
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'a', vector: [1, 0, 0, 0], year: 2024, draft: false },
    { id: 'b', vector: [0, 1, 0, 0], year: 2025 },
  ]);
  const store = new PostgresPassageStore({
    queryable: queryableOver(pool),
    passages: 'docs_passages',
    metadata: (columns) => {
      if (columns.draft === null) throw refused;
      return release(columns);
    },
  });
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: store,
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ a: [1, 0, 0, 0], b: [0, 1, 0, 0] }),
  });

  // Act
  const reads = await Promise.allSettled([
    store.get(['b']),
    store.neighbours({ source: 'doc-b', seq: 0, windowSize: 1 }),
    retriever.retrieve('b'),
    retriever.retrieveMany(['a', 'b'], { topK: 1 }),
  ]);
  const read = await store.get(['a']);

  // Assert
  for (const settled of reads) {
    assert.equal(
      settled.status === 'rejected' ? settled.reason : settled.value,
      refused,
    );
  }
  assert.deepEqual(read.get('a')?.metadata, { year: 2024, draft: false });
});

test("retrieve and retrieveMany pass the call's signal to the session, for the stored identities and for the search", async () => {
  // Arrange: the session records the signal of each query.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'x', vector: [1, 0, 0, 0] }]);
  const signals: (AbortSignal | undefined)[] = [];
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: {
            query: async (sql, parameters, options) => {
              signals.push(options?.signal);
              return (await pool.query<PostgresRow>(sql, [...parameters])).rows;
            },
          },
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ a: [1, 0, 0, 0], b: [0, 1, 0, 0] }),
  });
  const controller = new AbortController();
  const { signal } = controller;

  // Act
  const one = await retriever.retrieve('a', { signal });
  const many = await retriever.retrieveMany(['a', 'b'], { signal });

  // Assert
  assert.deepEqual(ids(one.passages), ['x']);
  assert.deepEqual(
    many.map(({ passages }) => ids(passages)),
    [['x'], ['x']],
  );
  assert.deepEqual(signals, [signal, signal, signal, signal]);
});

void test.each(
  [
    [
      'retrieve',
      async (retriever: PgvectorEmbeddingRetriever) =>
        (await retriever.retrieve('rotate a key')).passages,
    ],
    [
      'retrieveMany',
      async (retriever: PgvectorEmbeddingRetriever) =>
        (await retriever.retrieveMany(['rotate a key']))[0]?.passages,
    ],
  ] as const,
  ([call, act]) =>
    test(`${call} with a scoreThreshold keeps the passages whose score is at least the threshold, an equal score too, best first (#5734)`, async () => {
      // Arrange: the scores are 1, 0.5, 0 and -1 for the query.
      await using database = await server().database();
      const pool = database.pool();
      await contract(pool, [
        { id: 'a', vector: [3, 0, 0, 0] },
        { id: 'b', vector: [1, 1, 1, 1] },
        { id: 'c', vector: [0, 1, 0, 0] },
        { id: 'd', vector: [-1, 0, 0, 0] },
      ]);
      const retriever = new PgvectorEmbeddingRetriever({
        search: new PgvectorExactSearch(
          new PostgresPassageVectors({
            store: new PostgresPassageStore({
              queryable: queryableOver(pool),
              passages: 'docs_passages',
              metadata: (columns) => columns,
            }),
            table: 'docs_passage_vectors',
          }),
        ),
        model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
        scoreThreshold: 0.5,
      });

      // Act
      const passages = await act(retriever);

      // Assert
      assert.deepEqual(
        passages?.map(({ passage, score }) => [passage.id, score]),
        [
          ['a', 1],
          ['b', 0.5],
        ],
      );
    }),
);

test('without a scoreThreshold, a passage whose stored vector is zero reaches the caller with the score NaN that pgvector gives, never dropped by a threshold the caller did not set', async () => {
  // Arrange: <=> of a zero vector is NaN, and Postgres sorts NaN last.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'a', vector: [3, 0, 0, 0] },
    { id: 'z', vector: [0, 0, 0, 0] },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
  });

  // Act
  const { passages } = await retriever.retrieve('rotate a key');

  // Assert
  assert.deepEqual(
    passages.map(({ passage, score }) => [passage.id, score]),
    [
      ['a', 1],
      ['z', Number.NaN],
    ],
  );
});

void test.each(
  [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY].flatMap((topK) =>
    (['retrieve', 'retrieveMany'] as const).map(
      (method) => [method, topK] as const,
    ),
  ),
  ([method, topK]) =>
    test(`${method} with a topK of ${topK} in the call is a RangeError before any statement reaches the session or the model is called, as Elasticsearch refuses a bad size`, async () => {
      // Arrange: a session that records each statement.
      const statements: string[] = [];
      const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });
      const retriever = new PgvectorEmbeddingRetriever({
        search: new PgvectorExactSearch(
          new PostgresPassageVectors({
            store: new PostgresPassageStore({
              queryable: {
                query: async (sql) => {
                  statements.push(sql);
                  return [];
                },
              },
              passages: 'docs_passages',
              metadata: (columns) => columns,
            }),
            table: 'docs_passage_vectors',
          }),
        ),
        model,
      });

      // Act
      const call =
        method === 'retrieve'
          ? retriever.retrieve('rotate a key', { topK })
          : retriever.retrieveMany(['rotate a key'], { topK });

      // Assert
      await assert.rejects(call, {
        name: 'RangeError',
        message: `The topK is a whole number of 0 or more, not ${topK}`,
      });
      // A length, not deepEqual: deepEqual would narrow statements to never[].
      assert.equal(statements.length, 0);
      assert.equal(model.doEmbedCalls.length, 0);
    }),
);

const blankQueries: readonly (readonly [QueryType, string])[] = [
  ['', 'The query of a query bundle holds no word: got ""'],
  [' \n\t', 'The query of a query bundle holds no word: got " \\n\\t"'],
  [{ query: '   ' }, 'The query of a query bundle holds no word: got "   "'],
  [
    { query: 'rotate a key', customEmbeddings: ['rotate a key', '  '] },
    'The customEmbeddings of a query bundle hold a text of no word: got ["rotate a key","  "]',
  ],
];

void test.each(
  blankQueries.flatMap(([query, message]) =>
    (['retrieve', 'retrieveMany'] as const).map(
      (method) => [method, query, message] as const,
    ),
  ),
  ([method, query, message]) =>
    test(`${method} of ${JSON.stringify(query)}, a text of no word to embed, is a RangeError before any statement reaches the session or the model is called`, async () => {
      // Arrange: a session that records each statement.
      const statements: string[] = [];
      const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });
      const retriever = new PgvectorEmbeddingRetriever({
        search: new PgvectorExactSearch(
          new PostgresPassageVectors({
            store: new PostgresPassageStore({
              queryable: {
                query: async (sql) => {
                  statements.push(sql);
                  return [];
                },
              },
              passages: 'docs_passages',
              metadata: (columns) => columns,
            }),
            table: 'docs_passage_vectors',
          }),
        ),
        model,
      });
      // Act: retrieveMany checks each query, not only the first.
      const call =
        method === 'retrieve'
          ? retriever.retrieve(query, { topK: 3 })
          : retriever.retrieveMany(['rotate a key', query], { topK: 3 });

      // Assert
      await assert.rejects(call, { name: 'RangeError', message });
      // A length, not deepEqual: deepEqual would narrow statements to never[].
      assert.equal(statements.length, 0);
      assert.equal(model.doEmbedCalls.length, 0);
    }),
);

test('a topK of 0 in the call gives no passages and makes no call to the embedding model, since no work can reach the call', async () => {
  // Arrange
  const model = embeddingModel({
    'rotate a key': [1, 0, 0, 0],
    b: [0, 1, 0, 0],
  });
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'a', vector: [1, 0, 0, 0] }]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model,
  });

  // Act
  const result = await retriever.retrieve('rotate a key', { topK: 0 });
  const many = await retriever.retrieveMany(['rotate a key', 'b'], {
    topK: 0,
  });

  // Assert
  assert.deepEqual(result.passages, []);
  assert.deepEqual(
    many.map(({ passages }) => passages),
    [[], []],
  );
  assert.equal(model.doEmbedCalls.length, 0);
});

// The contract with a `tags` column of `type`, whose value for each row is
// the SQL in `tags`, and its passage vectors, whose metadata reads the tags.
// The column is platform setup: a store only reads metadata columns, and elt
// copies each in the type of its source row.
async function tagged(
  pool: pg.Pool,
  type: string,
  rows: readonly (Row & { readonly tags: string })[],
): Promise<
  PostgresPassageVectors<{ readonly tags: readonly string[] | null }>
> {
  await contract(pool, rows);
  await pool.query(`ALTER TABLE docs_passages ADD COLUMN tags ${type}`);
  for (const row of rows) {
    await pool.query(
      `UPDATE docs_passages SET tags = ${row.tags} WHERE id = $1`,
      [row.id],
    );
  }
  return new PostgresPassageVectors({
    store: new PostgresPassageStore({
      queryable: queryableOver(pool),
      passages: 'docs_passages',
      metadata: (columns) => ({
        tags: columns['tags'] === null ? null : strings(columns['tags']),
      }),
    }),
    table: 'docs_passage_vectors',
  });
}

void test.each(
  [
    { type: 'text[]', xy: `'{x,y}'`, x: `'{x}'`, z: `'{z}'` },
    { type: 'jsonb', xy: `'["x","y"]'`, x: `'["x"]'`, z: `'["z"]'` },
  ],
  ({ type, xy, x, z }) =>
    test(`under PgvectorExactSearch, a FieldCollapse on an array-typed field, a ${type} column, puts a passage in the group of each of its values, and a passage that heads several groups is one head that carries each value with the score of its best passage, so topK counts heads`, async () => {
      // Arrange: m heads x and y; n is in x behind m; o heads z.
      await using database = await server().database();
      const pool = database.pool();
      const vectors = await tagged(pool, type, [
        { id: 'm', vector: [1, 0, 0, 0], tags: xy },
        { id: 'n', vector: [1, 1, 0, 0], tags: x },
        { id: 'o', vector: [0, 1, 0, 0], tags: z },
      ]);
      const retriever = new PgvectorEmbeddingRetriever({
        search: new PgvectorExactSearch(vectors),
        model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
        grouping: new FieldCollapse({ field: 'metadata.tags' }),
      });

      // Act
      const heads = (await retriever.retrieve('rotate a key')).passages;
      const one = (await retriever.retrieve('rotate a key', { topK: 1 }))
        .passages;

      // Assert
      assert.deepEqual(
        heads.map(({ passage, score, collapse }) => [
          passage.id,
          score,
          collapse,
        ]),
        [
          [
            'm',
            1,
            {
              field: 'metadata.tags',
              nullPolicy: 'collapse',
              values: ['x', 'y'],
            },
          ],
          [
            'o',
            0,
            { field: 'metadata.tags', nullPolicy: 'collapse', values: ['z'] },
          ],
        ],
      );
      assert.deepEqual(heads[0]?.passage.metadata, { tags: ['x', 'y'] });
      assert.deepEqual(ids(one), ['m']);
    }),
);

void test.each(
  [
    { type: 'text[]', empty: `'{}'`, nothing: 'NULL' },
    { type: 'jsonb', empty: `'[]'`, nothing: `'null'` },
  ],
  ({ type, empty, nothing }) =>
    test(`under PgvectorExactSearch, the passages without a value of a ${type} column, null, ${nothing} or an empty array, are one group under the null policy 'collapse', the default, and each its own group under 'expand' (ADR 0025)`, async () => {
      // Arrange
      await using database = await server().database();
      const pool = database.pool();
      const vectors = await tagged(pool, type, [
        { id: 'a', vector: [1, 0, 0, 0], tags: 'NULL' },
        { id: 'b', vector: [1, 1, 0, 0], tags: empty },
        {
          id: 'c',
          vector: [0, 1, 0, 0],
          tags: type === 'jsonb' ? `'["t"]'` : `'{t}'`,
        },
        { id: 'd', vector: [-1, 1, 0, 0], tags: nothing },
      ]);
      const grouped = (nullPolicy: 'collapse' | 'expand' | undefined) =>
        new PgvectorEmbeddingRetriever({
          search: new PgvectorExactSearch(vectors),
          model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
          grouping: new FieldCollapse(
            nullPolicy === undefined
              ? { field: 'metadata.tags' }
              : { field: 'metadata.tags', nullPolicy },
          ),
        });

      // Act
      const byDefault = (await grouped(undefined).retrieve('rotate a key'))
        .passages;
      const collapsed = (await grouped('collapse').retrieve('rotate a key'))
        .passages;
      const expanded = (await grouped('expand').retrieve('rotate a key'))
        .passages;

      // Assert
      assert.deepEqual(
        collapsed.map(({ passage, collapse }) => [
          passage.id,
          collapse.nullPolicy,
          collapse.values,
        ]),
        [
          ['a', 'collapse', [null]],
          ['c', 'collapse', ['t']],
        ],
      );
      assert.deepEqual(byDefault, collapsed);
      assert.deepEqual(
        expanded.map(({ passage, collapse }) => [
          passage.id,
          collapse.nullPolicy,
          collapse.values,
        ]),
        [
          ['a', 'expand', [null]],
          ['b', 'expand', [null]],
          ['c', 'expand', ['t']],
          ['d', 'expand', [null]],
        ],
      );
    }),
);

test('under PgvectorExactSearch, a batch groups the hits of each query apart, so topK counts the heads of each query, and a head gives its vector when the call asks', async () => {
  // Arrange: sources A and B each hold two passages.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'a1', source: 'A', seq: 0, vector: [1, 0, 0, 0] },
    { id: 'a2', source: 'A', seq: 1, vector: [1, 1, 1, 1] },
    { id: 'b1', source: 'B', seq: 0, vector: [0, 1, 0, 0] },
    { id: 'b2', source: 'B', seq: 1, vector: [0, 1, 1, 0] },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ first: [1, 0, 0, 0], second: [0, 1, 0, 0] }),
    grouping: new FieldCollapse({ field: 'source' }),
  });

  // Act
  const [first, second] = await retriever.retrieveMany(['first', 'second'], {
    topK: 2,
    includeVectors: true,
  });

  // Assert
  assert.deepEqual(
    first?.passages.map(({ passage, score, vector, collapse }) => [
      passage.id,
      score,
      vector,
      collapse.values,
    ]),
    [
      ['a1', 1, [1, 0, 0, 0], ['A']],
      ['b1', 0, [0, 1, 0, 0], ['B']],
    ],
  );
  assert.deepEqual(
    second?.passages.map(({ passage, score }) => [passage.id, score]),
    [
      ['b1', 1],
      ['a2', 0.5],
    ],
  );
});

test("under PgvectorExactSearch, a grouping that a host writes through GroupingSql runs in the search's statement: here each source's first passage heads it, with its own score", async () => {
  // Arrange: in source A the passage at seq 0 is not the best.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    { id: 'a0', source: 'A', seq: 0, vector: [0, 1, 0, 0] },
    { id: 'a1', source: 'A', seq: 1, vector: [1, 0, 0, 0] },
    { id: 'b0', source: 'B', seq: 0, vector: [1, 1, 1, 1] },
    { id: 'b1', source: 'B', seq: 1, vector: [-1, 0, 0, 0] },
  ]);
  const firstOfSource: Grouping<
    StoredPassage,
    'similarity',
    { readonly field: 'source'; readonly nullPolicy: 'collapse' }
  > = {
    keys: { field: 'source', nullPolicy: 'collapse' },
    heads: (hits, sql) => {
      const [hit, first] = [sql.alias(), sql.alias()];
      return sql.sql`
        SELECT ${first}."query" AS "query", ${first}."id" AS "id", max(${first}."score") AS "score",
          ${sql.collapse({ field: 'source', nullPolicy: 'collapse', values: sql.collect(sql.sql`${first}."source"`, sql.sql`${first}."source"`) })} AS "collapse"
        FROM (
          SELECT ${sql.query(hit)} AS "query", ${sql.id(hit)} AS "id", ${sql.score(hit)} AS "score", ${sql.field(hit, 'source')} AS "source",
            ROW_NUMBER() OVER (PARTITION BY ${sql.query(hit)}, ${sql.field(hit, 'source')} ORDER BY ${sql.field(hit, 'seq')}) AS "rank"
          FROM (${hits}) ${hit}
        ) ${first}
        WHERE ${first}."rank" = ${sql.bind(1)}
        GROUP BY ${first}."query", ${first}."id"`;
    },
    members: (hits, sql) => {
      const hit = sql.alias();
      return sql.sql`
        SELECT ${sql.query(hit)} AS "query", FIRST_VALUE(${sql.id(hit)}) OVER (PARTITION BY ${sql.query(hit)}, ${sql.field(hit, 'source')} ORDER BY ${sql.field(hit, 'seq')}) AS "head", ${sql.id(hit)} AS "id", ${sql.score(hit)} AS "score"
        FROM (${hits}) ${hit}`;
    },
  };
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    grouping: firstOfSource,
  });

  // Act
  const heads = (await retriever.retrieve('rotate a key')).passages;

  // Assert
  assert.deepEqual(
    heads.map(({ passage, score, collapse }) => [passage.id, score, collapse]),
    [
      ['b0', 0.5, { field: 'source', nullPolicy: 'collapse', values: ['B'] }],
      ['a0', 0, { field: 'source', nullPolicy: 'collapse', values: ['A'] }],
    ],
  );
});

test('under PgvectorExactSearch, InnerHits gives each head the other passages of its group, best first, at most size of them, and the total of them all; a head past topK gives none', async () => {
  // Arrange: A holds a1 and 3 more; B holds b1 and b2.
  await using database = await server().database();
  const pool = database.pool();
  const vectors = await tagged(pool, 'jsonb', [
    { id: 'a1', source: 'A', vector: v10, tags: 'NULL' },
    { id: 'a2', source: 'A', vector: v08, tags: 'NULL' },
    { id: 'a3', source: 'A', vector: v06, tags: 'NULL' },
    { id: 'a4', source: 'A', vector: v05, tags: 'NULL' },
    { id: 'b1', source: 'B', vector: v00, tags: 'NULL' },
    { id: 'b2', source: 'B', vector: vm05, tags: 'NULL' },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    grouping: new InnerHits({
      over: new FieldCollapse({ field: 'source' }),
      size: 2,
    }),
  });
  const plain = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
  });

  // Act
  const one = (await retriever.retrieve('rotate a key', { topK: 1 })).passages;
  const [first] = one;
  const both = (await retriever.retrieve('rotate a key', { topK: 2 })).passages;

  // Assert
  const scores = new Map(
    (await plain.retrieve('rotate a key', { topK: 100 })).passages.map(
      ({ passage, score }) => [passage.id, score],
    ),
  );
  const score = (id: string): [string, number | undefined] => [
    id,
    scores.get(id),
  ];
  assert.deepEqual([first?.passage.id, first?.innerHits.total], ['a1', 3]);
  assert.deepEqual(members(first), [score('a2'), score('a3')]);
  assert.deepEqual(first?.innerHits.hits[0]?.passage, {
    id: 'a2',
    source: 'A',
    seq: 0,
    start: 0,
    end: 10,
    text: 'text of a2',
    metadata: { tags: null },
  });
  assert.deepEqual(ids(one), ['a1']);
  assert.deepEqual(
    both.map((head) => [head.passage.id, members(head), head.innerHits.total]),
    [
      ['a1', [score('a2'), score('a3')], 3],
      ['b1', [score('b2')], 1],
    ],
  );
});

test('under PgvectorExactSearch, a head that heads several groups of a multi-valued field gets the members of each of them, and none of a group that another passage heads; each query of a batch has its own', async () => {
  // Arrange: for the first query m heads x and y, o heads z; for the second
  // n heads x, o heads y and z, so m is a member of n and of o.
  await using database = await server().database();
  const pool = database.pool();
  const vectors = await tagged(pool, 'jsonb', [
    { id: 'm', vector: v10, tags: `'["x","y"]'` },
    { id: 'n', vector: v08, tags: `'["x"]'` },
    { id: 'o', vector: v06, tags: `'["y","z"]'` },
    { id: 'p', vector: v05, tags: `'["z"]'` },
    { id: 'q', vector: v00, tags: `'["w"]'` },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model: embeddingModel({ first: [1, 0, 0, 0], second: [0, 1, 0, 0] }),
    grouping: new InnerHits({
      over: new FieldCollapse({ field: 'metadata.tags' }),
    }),
  });

  // Act
  const [first, second] = await retriever.retrieveMany(['first', 'second'], {
    includeVectors: true,
  });

  // Assert
  const shape = (
    heads: typeof first extends { readonly passages: infer H } | undefined
      ? H
      : never,
  ) =>
    heads.map((head) => [
      head.passage.id,
      head.collapse.values,
      head.innerHits.hits.map(({ passage }) => passage.id),
      head.innerHits.total,
    ]);
  assert.deepEqual(shape(first?.passages ?? []), [
    ['m', ['x', 'y'], ['n', 'o'], 2],
    ['o', ['z'], ['p'], 1],
    ['q', ['w'], [], 0],
  ]);
  assert.deepEqual(shape(second?.passages ?? []), [
    ['q', ['w'], [], 0],
    ['o', ['y', 'z'], ['p', 'm'], 2],
    ['n', ['x'], ['m'], 1],
  ]);
  assert.deepEqual(first?.passages[0]?.innerHits.hits[0]?.vector, v08);
});

test('under PgvectorExactSearch, under a chain, the members of a head come from every level: the passages of each head below that it collapsed, not the passages that share its value', async () => {
  // Arrange: S1 and S2 are of p, so s1a heads S2 too; s2b of S2 is of q,
  // so it falls under s1a, not under s3a, the head of q.
  await using database = await server().database();
  const pool = database.pool();
  const vectors = await tagged(pool, 'jsonb', [
    { id: 's1a', source: 'S1', vector: v10, tags: `'["p"]'` },
    { id: 's1b', source: 'S1', vector: v06, tags: `'["p"]'` },
    { id: 's2a', source: 'S2', vector: v08, tags: `'["p"]'` },
    { id: 's2b', source: 'S2', vector: vm05, tags: `'["q"]'` },
    { id: 's3a', source: 'S3', vector: v00, tags: `'["q"]'` },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    grouping: new InnerHits({
      over: new FieldCollapse({
        field: 'metadata.tags',
        over: new FieldCollapse({ field: 'source' }),
      }),
    }),
  });
  const plain = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
  });

  // Act
  const heads = (await retriever.retrieve('rotate a key')).passages;

  // Assert
  const scores = new Map(
    (await plain.retrieve('rotate a key', { topK: 100 })).passages.map(
      ({ passage, score }) => [passage.id, score],
    ),
  );
  const score = (id: string): [string, number | undefined] => [
    id,
    scores.get(id),
  ];
  assert.deepEqual(
    heads.map((head) => [head.passage.id, members(head), head.innerHits.total]),
    [
      ['s1a', [score('s2a'), score('s1b'), score('s2b')], 3],
      ['s3a', [], 0],
    ],
  );
});

test("under PgvectorExactSearch, a collapse of the members keeps the best member of each value of its field, none of a value of the head's, and one of the passages without a value; 3 of them are given when the size is absent, and the total counts every member before that collapse, as Elasticsearch and Solr count the group", async () => {
  // Arrange: every passage is of A; a1 heads it with p.
  await using database = await server().database();
  const pool = database.pool();
  const vectors = await tagged(pool, 'jsonb', [
    { id: 'a1', source: 'A', vector: v10, tags: `'["p"]'` },
    { id: 'a2', source: 'A', vector: v08, tags: `'["p"]'` },
    { id: 'a3', source: 'A', vector: v06, tags: `'["q"]'` },
    { id: 'a4', source: 'A', vector: v05, tags: `'["q"]'` },
    { id: 'a5', source: 'A', vector: v00, tags: `'["r"]'` },
    { id: 'a6', source: 'A', vector: vm05, tags: 'NULL' },
    { id: 'a7', source: 'A', vector: vm06, tags: 'NULL' },
    { id: 'a8', source: 'A', vector: vm08, tags: `'["s"]'` },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    grouping: new InnerHits({
      over: new FieldCollapse({ field: 'source' }),
      collapse: { field: 'metadata.tags' },
    }),
  });
  const plain = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
  });

  // Act
  const [head] = (await retriever.retrieve('rotate a key')).passages;

  // Assert
  const scores = new Map(
    (await plain.retrieve('rotate a key', { topK: 100 })).passages.map(
      ({ passage, score }) => [passage.id, score],
    ),
  );
  const score = (id: string): [string, number | undefined] => [
    id,
    scores.get(id),
  ];
  assert.deepEqual(
    [head?.passage.id, members(head), head?.innerHits.total],
    ['a1', [score('a3'), score('a5'), score('a6')], 7],
  );
});

test('under PgvectorExactSearch, an InnerHits of size 0 gives each head the total of its members only, with no list of hits, counted before the collapse of the members', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  const vectors = await tagged(pool, 'jsonb', [
    { id: 'a1', source: 'A', vector: v10, tags: 'NULL' },
    { id: 'a2', source: 'A', vector: v08, tags: `'["q"]'` },
    { id: 'a3', source: 'A', vector: v06, tags: `'["q"]'` },
  ]);
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    grouping: new InnerHits({
      over: new FieldCollapse({ field: 'source' }),
      size: 0,
      collapse: { field: 'metadata.tags' },
    }),
  });

  // Act
  const heads = (await retriever.retrieve('rotate a key')).passages;

  // Assert
  assert.deepEqual(
    heads.map(({ passage, innerHits }) => [passage.id, innerHits]),
    [['a1', { total: 2 }]],
  );
});

test('under HnswSearch, a FieldCollapse walks the index for the passages of sources it has not headed, so topK counts heads of distinct sources when the nearest passages are of one source, and they are the heads of PgvectorExactSearch', async () => {
  // Arrange: the 16 nearest passages are of source big, more than 5
  // searches of 3 passages read, so a walk that did not pass by a source it
  // has headed would head big alone.
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [
    ...Array.from({ length: 16 }, (_, i) => ({
      id: `big${String(i + 1).padStart(2, '0')}`,
      source: 'big',
      seq: i,
      vector: [10, i + 1, 0, 0],
    })),
    { id: 'a1', source: 'A', vector: [10, 17, 0, 0] },
    { id: 'a2', source: 'A', seq: 1, vector: [10, 18, 0, 0] },
    { id: 'b1', source: 'B', vector: [10, 19, 0, 0] },
    { id: 'c1', source: 'C', vector: [-1, 1, 0, 0] },
  ]);
  const vectors = new PostgresPassageVectors({
    store: new PostgresPassageStore({
      queryable: queryableOver(pool),
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_passage_vectors',
  });
  const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });
  const grouping = new FieldCollapse({ field: 'source' });
  const walk = new PgvectorEmbeddingRetriever({
    search: new HnswSearch(vectors),
    model,
    grouping,
  });
  const exact = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model,
    grouping,
  });

  // Act
  const heads = (await walk.retrieve('rotate a key', { topK: 3 })).passages;
  const expected = (await exact.retrieve('rotate a key', { topK: 3 })).passages;

  // Assert
  assert.deepEqual(
    heads.map(({ passage, collapse }) => [passage.id, collapse.values]),
    [
      ['big01', ['big']],
      ['a1', ['A']],
      ['b1', ['B']],
    ],
  );
  assert.deepEqual(
    heads.map(({ passage, score, collapse }) => [passage.id, score, collapse]),
    expected.map(({ passage, score, collapse }) => [
      passage.id,
      score,
      collapse,
    ]),
  );
});

test('under HnswSearch, a FieldCollapse on an array-typed field walks on to a passage while one of its values is not headed, and a passage that heads several values is one head', async () => {
  // Arrange: x, z and z2 are in a, and the first search of 3 passages finds
  // them; y is in a behind them and heads b; w is in b behind y; v heads c
  // and d. The second search reads y only while a passage with one value
  // not headed stays in the walk.
  await using database = await server().database();
  const pool = database.pool();
  const vectors = await tagged(pool, 'text[]', [
    { id: 'x', vector: [1, 0, 0, 0], tags: `'{a}'` },
    { id: 'z', vector: [10, 1, 0, 0], tags: `'{a}'` },
    { id: 'z2', vector: [10, 1.5, 0, 0], tags: `'{a}'` },
    { id: 'y', vector: [10, 2, 0, 0], tags: `'{a,b}'` },
    { id: 'w', vector: [10, 3, 0, 0], tags: `'{b}'` },
    { id: 'v', vector: [0, 1, 0, 0], tags: `'{c,d}'` },
  ]);
  const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });
  const grouping = new FieldCollapse({ field: 'metadata.tags' });
  const walk = new PgvectorEmbeddingRetriever({
    search: new HnswSearch(vectors),
    model,
    grouping,
  });
  const exact = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(vectors),
    model,
    grouping,
  });

  // Act
  const heads = (await walk.retrieve('rotate a key', { topK: 3 })).passages;
  const expected = (await exact.retrieve('rotate a key', { topK: 3 })).passages;

  // Assert
  assert.deepEqual(
    heads.map(({ passage, collapse }) => [passage.id, collapse.values]),
    [
      ['x', ['a']],
      ['y', ['b']],
      ['v', ['c', 'd']],
    ],
  );
  assert.deepEqual(
    heads.map(({ passage, score, collapse }) => [passage.id, score, collapse]),
    expected.map(({ passage, score, collapse }) => [
      passage.id,
      score,
      collapse,
    ]),
  );
});

test('under HnswSearch, the walk ends after 5 searches of the index, as Qdrant ends its group search, so a FieldCollapse gives fewer heads than exist, with no error, where each search finds one source', async () => {
  // Arrange: 6 sources of 6 passages, each source nearer than the next, so
  // each search of topK 6 passages finds the passages of one source.
  await using database = await server().database();
  const pool = database.pool();
  await contract(
    pool,
    Array.from({ length: 36 }, (_, i) => ({
      id: `p${String(i).padStart(2, '0')}`,
      source: `s${Math.floor(i / 6)}`,
      seq: i % 6,
      vector: [100, i + 1, 0, 0],
    })),
  );
  const vectors = new PostgresPassageVectors({
    store: new PostgresPassageStore({
      queryable: queryableOver(pool),
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_passage_vectors',
  });
  const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });
  const grouping = new FieldCollapse({ field: 'source' });

  // Act
  const heads = (
    await new PgvectorEmbeddingRetriever({
      search: new HnswSearch(vectors),
      model,
      grouping,
    }).retrieve('rotate a key', { topK: 6 })
  ).passages;
  const exact = (
    await new PgvectorEmbeddingRetriever({
      search: new PgvectorExactSearch(vectors),
      model,
      grouping,
    }).retrieve('rotate a key', { topK: 6 })
  ).passages;

  // Assert
  assert.deepEqual(ids(heads), ['p00', 'p06', 'p12', 'p18', 'p24']);
  assert.deepEqual(ids(exact), ['p00', 'p06', 'p12', 'p18', 'p24', 'p30']);
});

void test.each(
  [
    {
      nullPolicy: 'collapse' as const,
      expected: [
        ['x1', ['x']],
        ['n01', [null]],
        ['t', ['t']],
      ],
    },
    {
      nullPolicy: 'expand' as const,
      expected: [
        ['x1', ['x']],
        ['n01', [null]],
        ['n02', [null]],
      ],
    },
  ],
  ({ nullPolicy, expected }) =>
    test(`under HnswSearch, the passages without a value are one group under the null policy 'collapse', which the walk heads once and passes by, and each their own group under 'expand', which the walk reads on (ADR 0025): here ${nullPolicy}`, async () => {
      // Arrange: x1 and x2 are in x; 13 passages without a tag come behind
      // them and before t. The first search of 3 finds x1, x2 and n01; under
      // 'collapse' a walk that read the null group again would spend its
      // other 4 searches of 3 on n02 to n13, and under 'expand' a walk that
      // passed the nulls by would reach t.
      await using database = await server().database();
      const pool = database.pool();
      const vectors = await tagged(pool, 'text[]', [
        { id: 'x1', vector: [100, 1, 0, 0], tags: `'{x}'` },
        { id: 'x2', vector: [100, 2, 0, 0], tags: `'{x}'` },
        ...Array.from({ length: 13 }, (_, i) => ({
          id: `n${String(i + 1).padStart(2, '0')}`,
          vector: [100, i + 3, 0, 0],
          tags: i % 2 === 0 ? 'NULL' : `'{}'`,
        })),
        { id: 't', vector: [100, 16, 0, 0], tags: `'{t}'` },
      ]);

      // Act
      const heads = (
        await new PgvectorEmbeddingRetriever({
          search: new HnswSearch(vectors),
          model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
          grouping: new FieldCollapse({ field: 'metadata.tags', nullPolicy }),
        }).retrieve('rotate a key', { topK: 3 })
      ).passages;

      // Assert
      assert.deepEqual(
        heads.map(({ passage, collapse }) => [passage.id, collapse.values]),
        expected,
      );
    }),
);

test('the grouping SQL of a vector search states its scale, similarity, which a group score of the host reads', async () => {
  // Arrange
  await using database = await server().database();
  const pool = database.pool();
  await contract(pool, [{ id: 'a1', vector: [1, 0, 0, 0] }]);
  const scales: string[] = [];
  const recordsScale: GroupScore<ScoreScale> = {
    aggregate: (score, sql) => {
      scales.push(sql.scale);
      return sql.sql`max(${score})`;
    },
  };
  const retriever = new PgvectorEmbeddingRetriever({
    search: new PgvectorExactSearch(
      new PostgresPassageVectors({
        store: new PostgresPassageStore({
          queryable: queryableOver(pool),
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passage_vectors',
      }),
    ),
    model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    grouping: new FieldCollapse({
      field: 'source',
      groupScore: recordsScale,
    }),
  });

  // Act
  const heads = (await retriever.retrieve('rotate a key')).passages;

  // Assert
  assert.deepEqual(ids(heads), ['a1']);
  assert.deepEqual(scales, ['similarity']);
});
