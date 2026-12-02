import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import mssql from 'mssql';

import { test } from '@zukhruf/parameterized-test';

import { ApproximateSearchUnavailableError, type Metadata } from '../index.ts';
import {
  ApproximateSearch,
  ExactSearch,
  SqlServerEmbeddingRetriever,
  SqlServerPassageStore,
  SqlServerPassageVectors,
  type SqlServerVectorSearch,
} from '../sqlserver.ts';
import { embeddingModel } from '../testing/embedding-model.ts';

// These tests need a DiskANN vector index of version 3, which only the Azure
// engines build, so they run against an Azure SQL Database by hand, with
// `nx run retrieval:test-azure`, and never on CI (ADR 0026). The target gives
// the process the connection in ~/.config/zukhruf/azure-sql.env.

const model = 'test/mini (16 dimensions)';

async function azure(): Promise<
  AsyncDisposable & { readonly pool: mssql.ConnectionPool }
> {
  const { env } = process;
  const pool = await new mssql.ConnectionPool({
    server: env['AZURE_SQL_SERVER'] ?? '',
    database: env['AZURE_SQL_DATABASE'] ?? '',
    user: env['AZURE_SQL_USER'] ?? '',
    password: env['AZURE_SQL_PASSWORD'] ?? '',
    options: { encrypt: true },
    connectionTimeout: 60_000,
    requestTimeout: 120_000,
  }).connect();
  return { pool, [Symbol.asyncDispose]: () => pool.close() };
}

// The passage contract as elt's Vectorizer writes it on Azure SQL: the
// passages, and the passage vectors as a base table keyed by passage id with
// a DiskANN index on the vector. 3,000 passages p1 to p3000, of 16
// dimensions from a fixed hash, so the index builds its graph (version 3); on
// a few hundred rows it stays a kNN index and the optimizer scans. The year
// of pN is 2000 + N % 50, so a year holds 2% of the passages. Each test has
// its own schema.
async function corpus(
  pool: mssql.ConnectionPool,
): Promise<AsyncDisposable & { readonly schema: string }> {
  const schema = `zz_${randomBytes(6).toHex()}`;
  const disposable = {
    schema,
    [Symbol.asyncDispose]: async () => {
      await pool.request().batch(`
        DROP TABLE IF EXISTS [${schema}].docs_passage_vectors;
        DROP TABLE IF EXISTS [${schema}].docs_passages;
        DROP SCHEMA IF EXISTS [${schema}];
      `);
    },
  };
  try {
    await pool.request().batch(`CREATE SCHEMA [${schema}]`);
    await pool.request().batch(`
      CREATE TABLE [${schema}].docs_passages (id NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY, source NVARCHAR(400) NOT NULL, seq INT NOT NULL, start INT NOT NULL, [end] INT NOT NULL, text NVARCHAR(MAX) NOT NULL, year INT NOT NULL);
      CREATE TABLE [${schema}].docs_passage_vectors (id NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY REFERENCES [${schema}].docs_passages (id), vector VECTOR(16) NOT NULL, model NVARCHAR(400) NOT NULL);
      INSERT INTO [${schema}].docs_passages
        SELECT CONCAT(N'p', value), CONCAT(N'doc-', value), 0, 0, 10, CONCAT(N'text of p', value), 2000 + value % 50
        FROM GENERATE_SERIES(1, 3000);
      WITH g AS (
        SELECT n.value AS n, CAST(CONCAT('[', (
          SELECT STRING_AGG(CONVERT(VARCHAR(20), CAST(x.v AS DECIMAL(9, 6))), ',') WITHIN GROUP (ORDER BY d.value)
          FROM GENERATE_SERIES(0, 15) d
          CROSS APPLY (SELECT SIN(n.value * 12.9898 + d.value * 78.233) * 43758.5453 AS r) r
          CROSS APPLY (SELECT r.r - FLOOR(r.r) - 0.5 AS v) x
        ), ']') AS VECTOR(16)) AS v
        FROM GENERATE_SERIES(1, 3000) n
      )
      INSERT INTO [${schema}].docs_passage_vectors SELECT CONCAT(N'p', n), v, N'${model}' FROM g;
      CREATE VECTOR INDEX docs_vector ON [${schema}].docs_passage_vectors ([vector]) WITH (METRIC = 'cosine', TYPE = 'DiskANN');
    `);
    const [index] = (
      await pool
        .request()
        .query(
          `SELECT build_parameters FROM sys.vector_indexes WHERE object_id = OBJECT_ID('[${schema}].docs_passage_vectors')`,
        )
    ).recordset;
    assert.match(
      String(index?.['build_parameters']),
      /"Version":"3"/,
      'the index must be of version 3',
    );
    return disposable;
  } catch (error) {
    await disposable[Symbol.asyncDispose]();
    throw error;
  }
}

async function insert(
  pool: mssql.ConnectionPool,
  schema: string,
  row: {
    readonly id: string;
    readonly vector: readonly number[];
    readonly model?: string;
    readonly year?: number;
  },
): Promise<void> {
  await pool
    .request()
    .input('id', row.id)
    .input('vector', JSON.stringify(row.vector))
    .input('model', row.model ?? model)
    .input('year', row.year ?? 1999).query(`
      INSERT INTO [${schema}].docs_passages VALUES (@id, @id, 0, 0, 10, @id, @year);
      INSERT INTO [${schema}].docs_passage_vectors VALUES (@id, CAST(@vector AS VECTOR(16)), @model);
    `);
}

async function storedVector(
  pool: mssql.ConnectionPool,
  schema: string,
  id: string,
): Promise<number[]> {
  const [row] = (
    await pool
      .request()
      .input('id', id)
      .query(
        `SELECT CAST(vector AS NVARCHAR(MAX)) AS vector FROM [${schema}].docs_passage_vectors WHERE id = @id`,
      )
  ).recordset;
  return JSON.parse(String(row?.['vector']));
}

function searches(
  pool: mssql.ConnectionPool,
  schema: string,
): {
  readonly approximate: SqlServerVectorSearch<Metadata>;
  readonly exact: SqlServerVectorSearch<Metadata>;
} {
  const vectors = new SqlServerPassageVectors({
    store: new SqlServerPassageStore({
      session: {
        query: async (sql, parameters) => {
          const request = pool.request();
          for (const [name, value] of Object.entries(parameters))
            request.input(name, value);
          return (await request.query(sql)).recordset ?? [];
        },
      },
      schema,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_passage_vectors',
  });
  return {
    approximate: new ApproximateSearch(vectors),
    exact: new ExactSearch(vectors),
  };
}

// These tests prove the answers of ApproximateSearch on an engine with a
// DiskANN index of version 3, whichever plan the optimizer picks: the index
// walk, or an exact scan when that costs less, as for a selective filter.
// That a statement of one query vector walks the index on 20,000 rows was
// measured once by its plan (backlog #5475, ~/.claude/scratch/v3-5475/rework);
// these tests do not assert a plan.
const random = [
  0.1, -0.2, 0.3, 0.05, -0.15, 0.25, -0.35, 0.4, 0.2, -0.1, 0.15, -0.3, 0.35,
  -0.05, 0.1, -0.25,
];

test('the passages come best first, each scored 1 - distance, and are the passages of ExactSearch', async () => {
  // Arrange
  await using connection = await azure();
  await using data = await corpus(connection.pool);
  const p7 = await storedVector(connection.pool, data.schema, 'p7');
  const { approximate, exact } = searches(connection.pool, data.schema);
  const embeddings = embeddingModel({ p7, random });
  const retriever = (search: SqlServerVectorSearch<Metadata>) =>
    new SqlServerEmbeddingRetriever({ search, model: embeddings });

  // Act
  const found = await retriever(approximate).retrieveMany(['p7', 'random'], {
    topK: 10,
  });
  const expected = await retriever(exact).retrieveMany(['p7', 'random'], {
    topK: 10,
  });

  // Assert
  assert.equal(found[0]?.passages[0]?.passage.id, 'p7');
  assert.ok(Math.abs((found[0]?.passages[0]?.score ?? 0) - 1) < 1e-6);
  for (const [i, list] of found.entries()) {
    const exactList = expected[i]?.passages ?? [];
    assert.deepEqual(
      list.passages.map(({ passage }) => passage.id),
      exactList.map(({ passage }) => passage.id),
    );
    for (const [j, { score }] of list.passages.entries())
      assert.ok(Math.abs((score ?? NaN) - (exactList[j]?.score ?? NaN)) < 1e-6);
  }
});

test('a filter that 2% of the passages pass still gives topK passages, as ExactSearch does', async () => {
  // Arrange
  await using connection = await azure();
  await using data = await corpus(connection.pool);
  const { approximate, exact } = searches(connection.pool, data.schema);
  const embeddings = embeddingModel({ random });
  const retriever = (search: SqlServerVectorSearch<Metadata>) =>
    new SqlServerEmbeddingRetriever({ search, model: embeddings });
  const options = {
    topK: 10,
    filter: { field: 'metadata.year', operator: '==', value: 2007 },
  } as const;

  // Act
  const found = await retriever(approximate).retrieve('random', options);
  const expected = await retriever(exact).retrieve('random', options);

  // Assert
  assert.equal(found.passages.length, 10);
  assert.ok(
    found.passages.every(({ passage }) => passage.metadata['year'] === 2007),
  );
  assert.deepEqual(
    found.passages.map(({ passage }) => passage.id),
    expected.passages.map(({ passage }) => passage.id),
  );
});

test('the search reads only the vectors of the model identity of the query', async () => {
  // Arrange
  await using connection = await azure();
  await using data = await corpus(connection.pool);
  for (const id of ['other-1', 'other-2', 'other-3'])
    await insert(connection.pool, data.schema, {
      id,
      vector: random,
      model: 'test/other (16 dimensions)',
    });
  const { approximate } = searches(connection.pool, data.schema);
  const retriever = new SqlServerEmbeddingRetriever({
    search: approximate,
    model: embeddingModel({ random }),
  });

  // Act
  const found = await retriever.retrieve('random', { topK: 10 });

  // Assert
  assert.equal(found.passages.length, 10);
  assert.ok(found.passages.every(({ passage }) => passage.id.startsWith('p')));
});

test('a passage inserted after the index exists is found', async () => {
  // Arrange
  await using connection = await azure();
  await using data = await corpus(connection.pool);
  await insert(connection.pool, data.schema, { id: 'late', vector: random });
  const { approximate } = searches(connection.pool, data.schema);
  const retriever = new SqlServerEmbeddingRetriever({
    search: approximate,
    model: embeddingModel({ random }),
  });

  // Act
  const found = await retriever.retrieve('random', { topK: 3 });

  // Assert
  assert.equal(found.passages[0]?.passage.id, 'late');
  assert.ok(Math.abs((found.passages[0]?.score ?? 0) - 1) < 1e-6);
});

test('passages at an equal distance come in the binary order of their ids', async () => {
  // Arrange
  await using connection = await azure();
  await using data = await corpus(connection.pool);
  // `B` sorts before `a` in binary order and after it in the
  // case-insensitive collation of the server.
  await insert(connection.pool, data.schema, { id: 'tie-a', vector: random });
  await insert(connection.pool, data.schema, { id: 'tie-B', vector: random });
  const { approximate } = searches(connection.pool, data.schema);
  const retriever = new SqlServerEmbeddingRetriever({
    search: approximate,
    model: embeddingModel({ random }),
  });

  // Act
  const found = await retriever.retrieve('random', { topK: 2 });

  // Assert
  assert.deepEqual(
    found.passages.map(({ passage }) => passage.id),
    ['tie-B', 'tie-a'],
  );
});

test('retrieveMany gives each query the list that retrieve gives it', async () => {
  // Arrange
  await using connection = await azure();
  await using data = await corpus(connection.pool);
  const vectors = {
    p7: await storedVector(connection.pool, data.schema, 'p7'),
    p1500: await storedVector(connection.pool, data.schema, 'p1500'),
    random,
  };
  const { approximate } = searches(connection.pool, data.schema);
  const retriever = new SqlServerEmbeddingRetriever({
    search: approximate,
    model: embeddingModel(vectors),
  });
  const queries = Object.keys(vectors);

  // Act
  const many = await retriever.retrieveMany(queries, { topK: 5 });
  const each = await Promise.all(
    queries.map((query) => retriever.retrieve(query, { topK: 5 })),
  );

  // Assert
  assert.deepEqual(
    many.map(({ passages }) => passages),
    each.map(({ passages }) => passages),
  );
});

test('an error of the engine other than the missing approximate search reaches the caller as it is', async () => {
  // Arrange
  await using connection = await azure();
  const { approximate } = searches(
    connection.pool,
    `zz_missing_${randomBytes(6).toHex()}`,
  );

  // Act
  const search = approximate.search(
    [random],
    { provider: 'test', modelId: 'mini', dimensions: 16 },
    {
      topK: 10,
    },
    undefined,
  );

  // Assert
  await assert.rejects(search, (error: unknown) => {
    assert.ok(!(error instanceof ApproximateSearchUnavailableError));
    assert.ok(Error.isError(error) && 'number' in error);
    assert.equal(error.number, 208);
    return true;
  });
});
