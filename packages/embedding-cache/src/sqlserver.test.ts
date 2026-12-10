import assert from 'node:assert/strict';
import { test } from 'node:test';

import { embedMany, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4 } from 'ai/test';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import {
  SqlServerDataSource,
  type SqlServerQueryable,
} from '@zukhruf/sql/sqlserver';
import { SqlServer, type SqlServerDatabase } from '@zukhruf/testing/sqlserver';

import { embeddingCacheMiddleware } from './index.ts';
import { SqlServerEmbeddingCacheStore } from './sqlserver.ts';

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

// The data source a host makes from its own connection; apply of the
// declaration runs in its transaction, and the store sends only queries.
const dataSource = (database: SqlServerDatabase) =>
  new SqlServerDataSource({
    server: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    options: { encrypt: false, trustServerCertificate: true },
  });

// The store over a table that the host applied first.
async function applied(
  source: SqlServerDataSource,
  table: string,
): Promise<SqlServerEmbeddingCacheStore> {
  await SqlServerEmbeddingCacheStore.declaration(table).apply(source, {
    rows: 'keep',
  });
  return SqlServerEmbeddingCacheStore.open({ queryable: source, table });
}

test('a hit from the SQL Server store gives exactly the numbers that the model gave', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = dataSource(database);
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
      store: await applied(source, 'dbo.embedding_cache'),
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

test('open on a database with no table throws SchemaDriftError that names it as missing, and makes no table', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = dataSource(database);
  // Act
  const opened = SqlServerEmbeddingCacheStore.open({
    queryable: source,
    table: 'dbo.embedding_cache',
  });

  // Assert
  await assert.rejects(opened, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'dbo.embedding_cache', kind: 'table', drift: 'missing' },
    ]);
    return true;
  });
  assert.deepEqual(await source.query('SELECT name FROM sys.tables', {}), []);
});

test('open on the table that an earlier version made throws SchemaDriftError that names it as stale, and keeps its entries after the host applies with rows keep', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = dataSource(database);
  // The DDL of the earlier store: the same shape, and no ledger row.
  const k = 'e'.repeat(64);
  await source.query(
    `CREATE TABLE [dbo].[embedding_cache] ([key] VARCHAR(64) NOT NULL PRIMARY KEY, vector VARBINARY(MAX) NOT NULL);
     INSERT INTO dbo.embedding_cache ([key], vector) VALUES ('${k}', 0x000000000000F03F);`,
    {},
  );
  const open = () =>
    SqlServerEmbeddingCacheStore.open({
      queryable: source,
      table: 'dbo.embedding_cache',
    });
  await assert.rejects(open(), (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'dbo.embedding_cache', kind: 'table', drift: 'stale' },
    ]);
    return true;
  });

  // Act
  await SqlServerEmbeddingCacheStore.declaration('dbo.embedding_cache').apply(
    source,
    { rows: 'keep' },
  );
  const store = await open();

  // Assert
  assert.deepEqual(await store.get([k]), new Map([[k, [1]]]));
});

test('the declaration of a table in another schema makes the table and the ledger in that schema, and the store reads and writes it there', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = dataSource(database);
  await source.query('CREATE SCHEMA cache', {});
  const store = await applied(source, 'cache.embedding_cache');
  // A key of the middleware is a sha256 in hex, 64 characters.
  const k = 'c'.repeat(64);

  // Act
  await store.set(new Map([[k, [1, 0]]]));

  // Assert
  assert.deepEqual(await store.get([k]), new Map([[k, [1, 0]]]));
  const tables = await source.query(
    "SELECT SCHEMA_NAME(schema_id) + N'.' + name AS name FROM sys.tables ORDER BY name",
    {},
  );
  assert.deepEqual(
    tables.map(({ name }) => name),
    ['cache.embedding_cache', 'cache.zukhruf_schema_drift'],
  );
  const columns = await source.query(
    `
    SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS length, IS_NULLABLE AS nullable
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = 'cache' AND TABLE_NAME = 'embedding_cache'
    ORDER BY ORDINAL_POSITION`,
    {},
  );
  assert.deepEqual(columns, [
    { name: 'key', type: 'varchar', length: 64, nullable: 'NO' },
    { name: 'vector', type: 'varbinary', length: -1, nullable: 'NO' },
  ]);
});

test('open gives its signal to the queries of its check, so a driver that honors the signal stops it', async () => {
  // Arrange
  const reason = new Error('the host stops');
  // A driver that honors the signal of a query, over a database it never reaches.
  const driver: Pick<SqlServerQueryable, 'query'> = {
    query: async (_sql, _parameters, options) => {
      options?.signal?.throwIfAborted();
      throw new Error('no signal reached the query');
    },
  };

  // Act
  const opened = SqlServerEmbeddingCacheStore.open({
    queryable: driver,
    table: 'dbo.embedding_cache',
    signal: AbortSignal.abort(reason),
  });

  // Assert
  await assert.rejects(opened, (error) => error === reason);
});

test('a new SQL Server store on the same database reads the entries of an earlier one', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = dataSource(database);
  await embedMany({
    model: wrapEmbeddingModel({
      model: model({ a: [0.1, 0.2] }),
      middleware: embeddingCacheMiddleware({
        store: await applied(source, 'dbo.embedding_cache'),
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
        store: await applied(source, 'dbo.embedding_cache'),
      }),
    }),
    values: ['a'],
  });

  // Assert
  assert.deepEqual(embeddings, [[0.1, 0.2]]);
  assert.equal(later.doEmbedCalls.length, 0);
});

test('a reserved word such as order works as the table name of the SQL Server store', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = dataSource(database);
  const fake = model({ a: [1, 0] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: await applied(source, 'dbo.order'),
    }),
  });
  await embedMany({ model: cached, values: ['a'] });

  // Act
  const { embeddings } = await embedMany({ model: cached, values: ['a'] });

  // Assert
  assert.deepEqual(embeddings, [[1, 0]]);
  assert.equal(fake.doEmbedCalls.length, 1);
});

test('the SQL Server store keeps the first vector that it got for a key', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = dataSource(database);
  const store = await applied(source, 'dbo.embedding_cache');
  // A key of the middleware is a sha256 in hex, 64 characters.
  const k = 'f'.repeat(64);
  await store.set(new Map([[k, [1, 0]]]));

  // Act
  await store.set(new Map([[k, [0, 1]]]));

  // Assert
  assert.deepEqual(await store.get([k]), new Map([[k, [1, 0]]]));
});

test('the declaration and open refuse a table name that is not a schema and a name, and send no SQL', async () => {
  // Arrange
  const queries: string[] = [];
  const recording: Pick<SqlServerQueryable, 'query'> = {
    query: async (sql) => {
      queries.push(sql);
      return [];
    },
  };
  const refused = (error: unknown) =>
    Error.isError(error) && error instanceof TypeError;

  // Act
  const declare = (table: string) => () =>
    SqlServerEmbeddingCacheStore.declaration(table);
  const open = (table: string) =>
    SqlServerEmbeddingCacheStore.open({ queryable: recording, table });

  // Assert
  assert.throws(declare('embedding_cache'), refused);
  assert.throws(declare('dbo.1cache'), refused);
  assert.throws(declare('dbo.cache; DROP TABLE x'), refused);
  await assert.rejects(open('embedding_cache'), refused);
  await assert.rejects(open('dbo.1cache'), refused);
  await assert.rejects(open('dbo.cache; DROP TABLE x'), refused);
  assert.deepEqual(queries, []);
});

test('a short key round-trips through the SQL Server store and is found by the same key', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = dataSource(database);
  const store = await applied(source, 'dbo.embedding_cache');
  await store.set(new Map([['k', [1, 0]]]));

  // Act
  const found = await store.get(['k']);

  // Assert
  assert.deepEqual(found, new Map([['k', [1, 0]]]));
});
