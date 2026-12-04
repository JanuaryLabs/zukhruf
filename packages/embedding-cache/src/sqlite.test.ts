import assert from 'node:assert/strict';
import { test } from 'node:test';

import { embedMany, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4 } from 'ai/test';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import { open } from '@zukhruf/sqlite-open';

import { embeddingCacheMiddleware } from './index.ts';
import { SqliteEmbeddingCacheStore } from './sqlite.ts';

// A real embedding model cannot run in CI. The AI SDK's own mock model stands
// in for it at the provider boundary: it gives the vector that the test names
// for each text and records each call.
function model(
  vectors: Record<string, readonly number[]>,
): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 100,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((text) => {
        const vector = vectors[text];
        if (vector === undefined)
          throw new Error(`The test names no vector for ${text}`);
        return [...vector];
      }),
      warnings: [],
    }),
  });
}

test('a hit from the SQLite store gives exactly the numbers that the model gave', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteEmbeddingCacheStore.declaration('embedding_cache').apply(database, {
    rows: 'keep',
  });
  const numbers = [
    0.1,
    1 / 3,
    -1e-300,
    123456.789,
    -0,
    Infinity,
    -Infinity,
    5e-324,
    NaN,
  ];
  const fake = model({ a: numbers });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new SqliteEmbeddingCacheStore({
        database,
        table: 'embedding_cache',
      }),
    }),
  });
  await embedMany({ model: cached, values: ['a'] });

  // Act
  const { embeddings } = await embedMany({ model: cached, values: ['a'] });

  // Assert
  assert.deepEqual(
    fake.doEmbedCalls.map(({ values }) => values),
    [['a']],
  );
  assert.deepEqual(embeddings, [numbers]);
});

test('a store over a database with no table throws SchemaDriftError that names it as missing, and makes no table', () => {
  // Arrange
  using database = open(':memory:');

  // Act
  const create = () =>
    new SqliteEmbeddingCacheStore({ database, table: 'embedding_cache' });

  // Assert
  assert.throws(create, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'embedding_cache', kind: 'table', drift: 'missing' },
    ]);
    return true;
  });
  assert.deepEqual(
    database.prepare('SELECT name FROM sqlite_schema').all(),
    [],
  );
});

test('a store over a table of another shape throws SchemaDriftError that names it as stale', () => {
  // Arrange
  using database = open(':memory:');
  database.exec(
    'CREATE TABLE embedding_cache (key TEXT PRIMARY KEY, vector BLOB NOT NULL, note TEXT)',
  );

  // Act
  const create = () =>
    new SqliteEmbeddingCacheStore({ database, table: 'embedding_cache' });

  // Assert
  assert.throws(create, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'embedding_cache', kind: 'table', drift: 'stale' },
    ]);
    return true;
  });
});

test('a table that an earlier version of the store made fits the declaration, and a store over it reads its entries', async () => {
  // Arrange
  using database = open(':memory:');
  // The DDL that the earlier store ran when a read found no table.
  database.exec(
    `CREATE TABLE IF NOT EXISTS "embedding_cache" (key TEXT PRIMARY KEY, vector BLOB NOT NULL);
     INSERT INTO embedding_cache (key, vector) VALUES ('k', unhex('000000000000F03F'))`,
  );

  // Act
  const store = new SqliteEmbeddingCacheStore({
    database,
    table: 'embedding_cache',
  });

  // Assert
  assert.deepEqual(await store.get(['k']), new Map([['k', [1]]]));
});

test('the declaration that the host applies makes the table that the store reads and writes', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteEmbeddingCacheStore.declaration('embedding_cache').apply(database, {
    rows: 'keep',
  });
  const cached = wrapEmbeddingModel({
    model: model({ a: [1, 0] }),
    middleware: embeddingCacheMiddleware({
      store: new SqliteEmbeddingCacheStore({
        database,
        table: 'embedding_cache',
      }),
    }),
  });

  // Act
  const { embeddings } = await embedMany({ model: cached, values: ['a'] });

  // Assert
  assert.deepEqual(embeddings, [[1, 0]]);
  assert.deepEqual(
    database
      .prepare(
        `SELECT name, type, pk, "notnull" FROM pragma_table_info('embedding_cache')`,
      )
      .all()
      .map((column) => ({ ...column })),
    [
      { name: 'key', type: 'TEXT', pk: 1, notnull: 0 },
      { name: 'vector', type: 'BLOB', pk: 0, notnull: 1 },
    ],
  );
});

test('a new SQLite store on the same database reads the entries of an earlier one', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteEmbeddingCacheStore.declaration('embedding_cache').apply(database, {
    rows: 'keep',
  });
  await embedMany({
    model: wrapEmbeddingModel({
      model: model({ a: [0.1, 0.2] }),
      middleware: embeddingCacheMiddleware({
        store: new SqliteEmbeddingCacheStore({
          database,
          table: 'embedding_cache',
        }),
      }),
    }),
    values: ['a'],
  });
  const later = model({});

  // Act
  const { embeddings } = await embedMany({
    model: wrapEmbeddingModel({
      model: later,
      middleware: embeddingCacheMiddleware({
        store: new SqliteEmbeddingCacheStore({
          database,
          table: 'embedding_cache',
        }),
      }),
    }),
    values: ['a'],
  });

  // Assert
  assert.deepEqual(embeddings, [[0.1, 0.2]]);
  assert.equal(later.doEmbedCalls.length, 0);
});

test('the declaration and the store refuse a table name that is not one identifier', () => {
  // Arrange
  using database = open(':memory:');
  const refused = (error: unknown) =>
    Error.isError(error) && error instanceof TypeError;

  // Act
  const declare = (table: string) => () =>
    SqliteEmbeddingCacheStore.declaration(table);
  const create = (table: string) => () =>
    new SqliteEmbeddingCacheStore({ database, table });

  // Assert
  assert.throws(declare('main.embedding_cache'), refused);
  assert.throws(declare('1cache'), refused);
  assert.throws(declare('cache; DROP TABLE x'), refused);
  assert.throws(create('main.embedding_cache'), refused);
  assert.throws(create('1cache'), refused);
  assert.throws(create('cache; DROP TABLE x'), refused);
  assert.deepEqual(
    database.prepare('SELECT name FROM sqlite_schema').all(),
    [],
  );
});

test('a reserved word such as order works as the table name of the SQLite store', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteEmbeddingCacheStore.declaration('order').apply(database, {
    rows: 'keep',
  });
  const fake = model({ a: [1, 0] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new SqliteEmbeddingCacheStore({ database, table: 'order' }),
    }),
  });
  await embedMany({ model: cached, values: ['a'] });

  // Act
  const { embeddings } = await embedMany({ model: cached, values: ['a'] });

  // Assert
  assert.deepEqual(embeddings, [[1, 0]]);
  assert.equal(fake.doEmbedCalls.length, 1);
});

test('the SQLite store keeps the first vector that it got for a key', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteEmbeddingCacheStore.declaration('embedding_cache').apply(database, {
    rows: 'keep',
  });
  const store = new SqliteEmbeddingCacheStore({
    database,
    table: 'embedding_cache',
  });
  await store.set(new Map([['k', [1, 0]]]));

  // Act
  await store.set(new Map([['k', [0, 1]]]));

  // Assert
  assert.deepEqual(await store.get(['k']), new Map([['k', [1, 0]]]));
});

test('a declaration of the table that a host names in another case owns the same table, so its apply is not refused', () => {
  // Arrange
  using database = open(':memory:');
  SqliteEmbeddingCacheStore.declaration('Embedding_Cache').apply(database, {
    rows: 'replace',
  });

  // Act
  SqliteEmbeddingCacheStore.declaration('embedding_cache').apply(database, {
    rows: 'keep',
  });

  // Assert
  new SqliteEmbeddingCacheStore({ database, table: 'embedding_cache' });
});
