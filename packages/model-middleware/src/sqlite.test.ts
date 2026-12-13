import assert from 'node:assert/strict';
import { test } from 'node:test';

import { embedMany, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4 } from 'ai/test';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import { open } from '@zukhruf/sqlite-open';

import { embeddingCacheMiddleware } from './index.ts';
import { SqliteModelCacheStore } from './sqlite.ts';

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
  SqliteModelCacheStore.declaration('model_cache').apply(database, {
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
      store: new SqliteModelCacheStore({
        database,
        table: 'model_cache',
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
    new SqliteModelCacheStore({ database, table: 'model_cache' });

  // Assert
  assert.throws(create, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'model_cache', kind: 'table', drift: 'missing' },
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
    'CREATE TABLE model_cache (key TEXT PRIMARY KEY, value BLOB NOT NULL, note TEXT)',
  );

  // Act
  const create = () =>
    new SqliteModelCacheStore({ database, table: 'model_cache' });

  // Assert
  assert.throws(create, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'model_cache', kind: 'table', drift: 'stale' },
    ]);
    return true;
  });
});

test('a table of the earlier embedding cache, with its vector column, is stale, so a host takes a new table', () => {
  // Arrange
  using database = open(':memory:');
  // The table that SqliteEmbeddingCacheStore declared before this package.
  database.exec(
    'CREATE TABLE "model_cache" (key TEXT PRIMARY KEY, vector BLOB NOT NULL)',
  );

  // Act
  const create = () =>
    new SqliteModelCacheStore({ database, table: 'model_cache' });

  // Assert
  assert.throws(create, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'model_cache', kind: 'table', drift: 'stale' },
    ]);
    return true;
  });
});

test('the declaration that the host applies makes the table that the store reads and writes', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteModelCacheStore.declaration('model_cache').apply(database, {
    rows: 'keep',
  });
  const cached = wrapEmbeddingModel({
    model: model({ a: [1, 0] }),
    middleware: embeddingCacheMiddleware({
      store: new SqliteModelCacheStore({
        database,
        table: 'model_cache',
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
        `SELECT name, type, pk, "notnull" FROM pragma_table_info('model_cache')`,
      )
      .all()
      .map((column) => ({ ...column })),
    [
      { name: 'key', type: 'TEXT', pk: 1, notnull: 0 },
      { name: 'value', type: 'BLOB', pk: 0, notnull: 1 },
    ],
  );
});

test('a new SQLite store on the same database reads the entries of an earlier one', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteModelCacheStore.declaration('model_cache').apply(database, {
    rows: 'keep',
  });
  await embedMany({
    model: wrapEmbeddingModel({
      model: model({ a: [0.1, 0.2] }),
      middleware: embeddingCacheMiddleware({
        store: new SqliteModelCacheStore({
          database,
          table: 'model_cache',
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
        store: new SqliteModelCacheStore({
          database,
          table: 'model_cache',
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
    SqliteModelCacheStore.declaration(table);
  const create = (table: string) => () =>
    new SqliteModelCacheStore({ database, table });

  // Assert
  assert.throws(declare('main.model_cache'), refused);
  assert.throws(declare('1cache'), refused);
  assert.throws(declare('cache; DROP TABLE x'), refused);
  assert.throws(create('main.model_cache'), refused);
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
  SqliteModelCacheStore.declaration('order').apply(database, {
    rows: 'keep',
  });
  const fake = model({ a: [1, 0] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new SqliteModelCacheStore({ database, table: 'order' }),
    }),
  });
  await embedMany({ model: cached, values: ['a'] });

  // Act
  const { embeddings } = await embedMany({ model: cached, values: ['a'] });

  // Assert
  assert.deepEqual(embeddings, [[1, 0]]);
  assert.equal(fake.doEmbedCalls.length, 1);
});

test('the SQLite store keeps the first value that it got for a key', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteModelCacheStore.declaration('model_cache').apply(database, {
    rows: 'keep',
  });
  const store = new SqliteModelCacheStore({
    database,
    table: 'model_cache',
  });
  await store.set(new Map([['k', new Uint8Array([1, 0])]]));

  // Act
  await store.set(new Map([['k', new Uint8Array([0, 1])]]));

  // Assert
  assert.deepEqual(
    await store.get(['k']),
    new Map([['k', new Uint8Array([1, 0])]]),
  );
});

test('a declaration of the table that a host names in another case owns the same table, so its apply is not refused', () => {
  // Arrange
  using database = open(':memory:');
  SqliteModelCacheStore.declaration('Model_Cache').apply(database, {
    rows: 'replace',
  });

  // Act
  SqliteModelCacheStore.declaration('model_cache').apply(database, {
    rows: 'keep',
  });

  // Assert
  new SqliteModelCacheStore({ database, table: 'model_cache' });
});

test('the SQLite store rejects a get or a set with an aborted signal with its reason, and writes nothing', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteModelCacheStore.declaration('model_cache').apply(database, {
    rows: 'keep',
  });
  const store = new SqliteModelCacheStore({ database, table: 'model_cache' });
  const reason = new Error('the host stops');
  const signal = AbortSignal.abort(reason);

  // Act
  const get = store.get(['k'], { signal });
  const set = store.set(new Map([['k', new Uint8Array([1])]]), { signal });

  // Assert
  await assert.rejects(get, (error) => error === reason);
  await assert.rejects(set, (error) => error === reason);
  assert.deepEqual(await store.get(['k']), new Map());
});

test('a value of no bytes round-trips through the SQLite store', async () => {
  // Arrange
  using database = open(':memory:');
  SqliteModelCacheStore.declaration('model_cache').apply(database, {
    rows: 'keep',
  });
  const store = new SqliteModelCacheStore({ database, table: 'model_cache' });
  await store.set(new Map([['k', new Uint8Array()]]));

  // Act
  const found = await store.get(['k']);

  // Assert
  assert.deepEqual(found, new Map([['k', new Uint8Array()]]));
});
