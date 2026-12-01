import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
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

// mssql throws the last error of a statement and keeps the earlier ones of
// the same statement in `precedingErrors`.
function precedingErrors(error: Error): Error[] {
  return 'precedingErrors' in error && Array.isArray(error.precedingErrors)
    ? error.precedingErrors.filter((preceding) => Error.isError(preceding))
    : [];
}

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
    const pool = await database.pool();
    await pool.request().batch(`
      CREATE TABLE docs_passages (id NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY, source NVARCHAR(400) NOT NULL, seq INT NOT NULL, start INT NOT NULL, [end] INT NOT NULL, text NVARCHAR(MAX) NOT NULL);
      CREATE TABLE docs_passage_vectors (id NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY REFERENCES docs_passages (id), vector VECTOR(4) NOT NULL, model NVARCHAR(400) NOT NULL);
      INSERT INTO docs_passages VALUES (N'a', N'doc-a', 0, 0, 10, N'text of a');
      INSERT INTO docs_passage_vectors VALUES (N'a', CAST('[1,0,0,0]' AS VECTOR(4)), N'test/mini (4 dimensions)');
    `);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ApproximateSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            session: {
              query: async (sql, parameters) => {
                const request = pool.request();
                for (const [name, value] of Object.entries(parameters))
                  request.input(name, value);
                return (await request.query(sql)).recordset ?? [];
              },
            },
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
      assert.ok(Error.isError(error.cause));
      assert.equal(error.cause.name, 'RequestError');
      const refusals = [error.cause, ...precedingErrors(error.cause)];
      assert.ok(
        refusals.some(
          (refusal) =>
            'number' in refusal &&
            refusal.number === 102 &&
            refusal.message.includes("'APPROXIMATE'"),
        ),
        'SQL Server 2025 refuses the APPROXIMATE clause itself (error 102), not another part of the statement',
      );
      return true;
    });
  },
);
