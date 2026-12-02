import assert from 'node:assert/strict';
import { test } from 'node:test';

import { embedMany, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4 } from 'ai/test';
import mssql from 'mssql';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import type { SqlServerSession as DeclarationSession } from '@zukhruf/schema-drift/sqlserver';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { embeddingCacheMiddleware } from './index.ts';
import {
  SqlServerEmbeddingCacheStore,
  type SqlServerSession,
} from './sqlserver.ts';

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

// The session a host writes over mssql, as the README shows: queries on the
// pool, and a transaction of mssql.Transaction for apply of the declaration.
// The store takes it too, and sends only queries.
function session(pool: mssql.ConnectionPool): DeclarationSession {
  return {
    async query(sql, parameters) {
      const request = pool.request();
      for (const [name, value] of Object.entries(parameters))
        request.input(name, value);
      return (await request.query(sql)).recordset ?? [];
    },
    async transaction(work) {
      const transaction = new mssql.Transaction(pool);
      await transaction.begin();
      try {
        const inner: DeclarationSession = {
          async query(sql, parameters) {
            const request = new mssql.Request(transaction);
            for (const [name, value] of Object.entries(parameters))
              request.input(name, value);
            return (await request.query(sql)).recordset ?? [];
          },
          transaction: async (nested) => nested(inner),
        };
        await work(inner);
        await transaction.commit();
      } catch (error) {
        await transaction.rollback();
        throw error;
      }
    },
  };
}

// The store over a table that the host applied first.
async function applied(
  pool: mssql.ConnectionPool,
  table: string,
): Promise<SqlServerEmbeddingCacheStore> {
  await SqlServerEmbeddingCacheStore.declaration(table).apply(session(pool), {
    rows: 'keep',
  });
  return SqlServerEmbeddingCacheStore.open({ session: session(pool), table });
}

test('a hit from the SQL Server store gives exactly the numbers that the model gave', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  try {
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
        store: await applied(pool, 'dbo.embedding_cache'),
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
  } finally {
    await pool.close();
  }
});

test('open on a database with no table throws SchemaDriftError that names it as missing, and makes no table', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  try {
    // Act
    const opened = SqlServerEmbeddingCacheStore.open({
      session: session(pool),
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
    assert.deepEqual(
      (await pool.request().query('SELECT name FROM sys.tables')).recordset,
      [],
    );
  } finally {
    await pool.close();
  }
});

test('open on the table that an earlier version made throws SchemaDriftError that names it as stale, and keeps its entries after the host applies with rows keep', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  try {
    // The DDL of the earlier store: the same shape, and no ledger row.
    const k = 'e'.repeat(64);
    await pool.request().query(
      `CREATE TABLE [dbo].[embedding_cache] ([key] VARCHAR(64) NOT NULL PRIMARY KEY, vector VARBINARY(MAX) NOT NULL);
       INSERT INTO dbo.embedding_cache ([key], vector) VALUES ('${k}', 0x000000000000F03F);`,
    );
    const open = () =>
      SqlServerEmbeddingCacheStore.open({
        session: session(pool),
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
      session(pool),
      { rows: 'keep' },
    );
    const store = await open();

    // Assert
    assert.deepEqual(await store.get([k]), new Map([[k, [1]]]));
  } finally {
    await pool.close();
  }
});

test('the declaration of a table in another schema makes the table and the ledger in that schema, and the store reads and writes it there', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  try {
    await pool.request().query('CREATE SCHEMA cache');
    const store = await applied(pool, 'cache.embedding_cache');
    // A key of the middleware is a sha256 in hex, 64 characters.
    const k = 'c'.repeat(64);

    // Act
    await store.set(new Map([[k, [1, 0]]]));

    // Assert
    assert.deepEqual(await store.get([k]), new Map([[k, [1, 0]]]));
    const tables = await pool
      .request()
      .query<{ name: string }>(
        "SELECT SCHEMA_NAME(schema_id) + N'.' + name AS name FROM sys.tables ORDER BY name",
      );
    assert.deepEqual(
      tables.recordset.map(({ name }) => name),
      ['cache.embedding_cache', 'cache.zukhruf_schema_drift'],
    );
    const columns = await pool.request().query(`
      SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS length, IS_NULLABLE AS nullable
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = 'cache' AND TABLE_NAME = 'embedding_cache'
      ORDER BY ORDINAL_POSITION`);
    assert.deepEqual(columns.recordset, [
      { name: 'key', type: 'varchar', length: 64, nullable: 'NO' },
      { name: 'vector', type: 'varbinary', length: -1, nullable: 'NO' },
    ]);
  } finally {
    await pool.close();
  }
});

test('open gives its signal to the queries of its check, so a driver that honors the signal stops it', async () => {
  // Arrange
  const reason = new Error('the host stops');
  // A driver that honors the signal of a query, over a database it never reaches.
  const driver: SqlServerSession = {
    query: async (_sql, _parameters, options) => {
      options?.signal?.throwIfAborted();
      throw new Error('no signal reached the query');
    },
  };

  // Act
  const opened = SqlServerEmbeddingCacheStore.open({
    session: driver,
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
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  try {
    await embedMany({
      model: wrapEmbeddingModel({
        model: model({ a: [0.1, 0.2] }),
        middleware: embeddingCacheMiddleware({
          store: await applied(pool, 'dbo.embedding_cache'),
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
          store: await applied(pool, 'dbo.embedding_cache'),
        }),
      }),
      values: ['a'],
    });

    // Assert
    assert.deepEqual(embeddings, [[0.1, 0.2]]);
    assert.equal(later.doEmbedCalls.length, 0);
  } finally {
    await pool.close();
  }
});

test('a reserved word such as order works as the table name of the SQL Server store', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  try {
    const fake = model({ a: [1, 0] });
    const cached = wrapEmbeddingModel({
      model: fake,
      middleware: embeddingCacheMiddleware({
        store: await applied(pool, 'dbo.order'),
      }),
    });
    await embedMany({ model: cached, values: ['a'] });

    // Act
    const { embeddings } = await embedMany({ model: cached, values: ['a'] });

    // Assert
    assert.deepEqual(embeddings, [[1, 0]]);
    assert.equal(fake.doEmbedCalls.length, 1);
  } finally {
    await pool.close();
  }
});

test('the SQL Server store keeps the first vector that it got for a key', async () => {
  // Arrange
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  try {
    const store = await applied(pool, 'dbo.embedding_cache');
    // A key of the middleware is a sha256 in hex, 64 characters.
    const k = 'f'.repeat(64);
    await store.set(new Map([[k, [1, 0]]]));

    // Act
    await store.set(new Map([[k, [0, 1]]]));

    // Assert
    assert.deepEqual(await store.get([k]), new Map([[k, [1, 0]]]));
  } finally {
    await pool.close();
  }
});

test('the declaration and open refuse a table name that is not a schema and a name, and send no SQL', async () => {
  // Arrange
  const queries: string[] = [];
  const recording: SqlServerSession = {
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
    SqlServerEmbeddingCacheStore.open({ session: recording, table });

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
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  try {
    const store = await applied(pool, 'dbo.embedding_cache');
    await store.set(new Map([['k', [1, 0]]]));

    // Act
    const found = await store.get(['k']);

    // Assert
    assert.deepEqual(found, new Map([['k', [1, 0]]]));
  } finally {
    await pool.close();
  }
});
