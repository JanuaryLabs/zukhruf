import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { SqlServerDataSource, SqlServerError } from '@zukhruf/sql/sqlserver';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { ApproximateSearchUnavailableError } from '../index.ts';
import {
  ApproximateSearch,
  SqlServerEmbeddingRetriever,
  SqlServerPassageStore,
  SqlServerPassageVectors,
} from '../sqlserver.ts';
import { embeddingModel } from '../testing/embedding-model.ts';

// SQL Server 2025 crashes at start about once in 41 starts when an arm64
// engine emulates amd64 (#5469), so a test that runs it runs only where the
// engine runs amd64 natively, as on CI.
const emulation = await SqlServer.emulation({ environment: process.env });

// The tests of the search itself need a DiskANN index of version 3, which no
// container gives: they are in approximate-search.azure.spec.ts.
test(
  'on SQL Server 2025 the search rejects with ApproximateSearchUnavailableError, whose cause is the error of the engine',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image: 'mcr.microsoft.com/mssql/server:2025-latest',
    }).database();
    await using source = new SqlServerDataSource({
      server: database.host,
      port: database.port,
      user: database.user,
      password: database.password,
      database: database.database,
      options: { encrypt: false, trustServerCertificate: true },
    });
    await source.query(
      `
      CREATE TABLE docs_passages (id NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY, source NVARCHAR(400) NOT NULL, seq INT NOT NULL, start INT NOT NULL, [end] INT NOT NULL, text NVARCHAR(MAX) NOT NULL);
      CREATE TABLE docs_passage_vectors (id NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY REFERENCES docs_passages (id), vector VECTOR(4) NOT NULL, model NVARCHAR(400) NOT NULL);
      INSERT INTO docs_passages VALUES (N'a', N'doc-a', 0, 0, 10, N'text of a');
      INSERT INTO docs_passage_vectors VALUES (N'a', CAST('[1,0,0,0]' AS VECTOR(4)), N'test/mini (4 dimensions)');
    `,
      {},
    );
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ApproximateSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    });

    // Act
    const retrieval = retriever.retrieve('rotate a key');

    // Assert
    await assert.rejects(retrieval, (error: unknown) => {
      assert.ok(error instanceof ApproximateSearchUnavailableError);
      assert.match(error.message, /DiskANN vector index of version 3/);
      assert.ok(error.cause instanceof SqlServerError);
      // SQL Server 2025 refuses the APPROXIMATE clause itself, not another
      // part of the statement.
      assert.equal(error.cause.number, 102);
      assert.match(error.cause.message, /'APPROXIMATE'/);
      return true;
    });
  },
);
