import assert from 'node:assert/strict';
import { hash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readFile } from 'node:fs/promises';

import sql from 'mssql';

import { Docker, type EngineApi } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { waitFor } from '../async/wait-for.ts';
import { SqlServer, type SqlServerDatabase } from './sqlserver.ts';

// SQL Server 2025 crashes at start about once in 41 starts when an arm64
// engine emulates amd64 (lsass, errno 11; #5469), so the claims run only where
// the engine runs amd64 natively, as on CI.
const emulation = await SqlServer.emulation({ environment: process.env });

/**
 * Gives a runner of requests to a pool of the database, which `await using`
 * closes. Each request ends on the signal, the bound of the test, and not on
 * mssql's 15 s requestTimeout: an emulated engine under load runs a batch
 * longer.
 */
async function boundedRequests(
  database: SqlServerDatabase,
  signal: AbortSignal,
) {
  const pool = await new sql.ConnectionPool({
    ...database.config,
    requestTimeout: 0,
  }).connect();
  const run = async <T>(
    requests: (request: sql.Request) => Promise<T>,
  ): Promise<T> => {
    const request = pool.request();
    using _cancel = addAbortListener(signal, () => request.cancel());
    return await requests(request);
  };
  return Object.assign(run, {
    [Symbol.asyncDispose]: () => pool.close(),
  });
}

test(
  'the server has the full-text component and runs SQL Server 2025 CU11, the version of the pinned digest',
  { skip: emulation, todo: '#6800' },
  async (t) => {
    // Arrange
    const sqlServer = new SqlServer({ environment: process.env });

    // Act
    await using database = await sqlServer.start();
    await using bounded = await boundedRequests(database, t.signal);
    const { recordset } = await bounded((request) =>
      request.query<{ installed: number; version: string }>(
        "SELECT FULLTEXTSERVICEPROPERTY('IsFullTextInstalled') AS installed, CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(32)) AS version",
      ),
    );

    // Assert: 17.0.5065.9 is the label com.microsoft.version of
    // mcr.microsoft.com/mssql/server:2025-CU11-ubuntu-24.04@sha256:05644dad….
    assert.deepEqual(recordset[0], { installed: 1, version: '17.0.5065.9' });
  },
);

test(
  'the server answers CONTAINSTABLE over a full-text index with the matching keys and their rank',
  { skip: emulation, todo: '#6800' },
  async (t) => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).start();
    await using bounded = await boundedRequests(database, t.signal);
    await bounded((request) =>
      request.batch(`
    CREATE TABLE passage (id int NOT NULL CONSTRAINT pk_passage PRIMARY KEY, body nvarchar(200) NOT NULL);
    INSERT INTO passage VALUES
      (1, N'The quick brown fox jumps over the dog'),
      (2, N'A passage about retrieval'),
      (3, N'The lease ends when the holder exits');
    CREATE FULLTEXT CATALOG passage_catalog AS DEFAULT;
    CREATE FULLTEXT INDEX ON passage (body LANGUAGE 1033) KEY INDEX pk_passage WITH CHANGE_TRACKING AUTO;
  `),
    );
    await waitFor(
      async () => {
        const { recordset } = await bounded((request) =>
          request.query<{
            status: number;
            items: number;
          }>(
            "SELECT OBJECTPROPERTYEX(OBJECT_ID('passage'), 'TableFulltextPopulateStatus') AS status, OBJECTPROPERTYEX(OBJECT_ID('passage'), 'TableFulltextItemCount') AS items",
          ),
        );
        assert.deepEqual(recordset[0], { status: 0, items: 3 });
      },
      { signal: t.signal },
    );

    // Act
    const { recordset } = await bounded((request) =>
      request.query<{ id: number; rank: number }>(
        `SELECT [KEY] AS id, RANK AS rank FROM CONTAINSTABLE(passage, body, N'"passage" OR "lease"') ORDER BY [KEY]`,
      ),
    );

    // Assert
    assert.deepEqual(
      recordset.map(({ id }) => id),
      [2, 3],
    );
    assert.ok(
      recordset.every(({ rank }) => rank > 0),
      `Each match has a rank: ${JSON.stringify(recordset)}`,
    );
  },
);

test(
  'the server with Full-Text Search keeps VECTOR and VECTOR_DISTANCE',
  { skip: emulation },
  async (t) => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).start();
    await using bounded = await boundedRequests(database, t.signal);
    await bounded((request) =>
      request.batch(`
    CREATE TABLE embedding (id int NOT NULL PRIMARY KEY, vector VECTOR(3) NOT NULL);
    INSERT INTO embedding VALUES (1, '[0, 1, 0]'), (2, '[1, 0, 0]'), (3, '[0.7, 0.7, 0]');
  `),
    );

    // Act
    const { recordset } = await bounded((request) =>
      request.query<{ id: number }>(
        "SELECT id FROM embedding ORDER BY VECTOR_DISTANCE('cosine', vector, CAST('[1, 0, 0]' AS VECTOR(3)))",
      ),
    );
    const installed = await bounded((request) =>
      request.query<{ installed: number }>(
        "SELECT FULLTEXTSERVICEPROPERTY('IsFullTextInstalled') AS installed",
      ),
    );

    // Assert
    assert.deepEqual(
      recordset.map(({ id }) => id),
      [2, 3, 1],
    );
    assert.deepEqual(installed.recordset, [{ installed: 1 }]);
  },
);

test(
  'a second start runs the image that the first one built, tagged with the hash of its Dockerfile, and builds none',
  {
    skip: emulation,
  },
  async (t) => {
    // Arrange
    const options = { environment: process.env };
    await using docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    await docker.images.pull('busybox:1.37.0');
    await (await new SqlServer(options).start()).cleanup();
    // A build tags its image, also when it gives the same image ID again. The
    // record starts when watch() resolves, and ends at the tag of a sentinel.
    const tagEvents = await docker.watch({
      filters: { type: ['image'], event: ['tag'] },
      signal: t.signal,
    });
    let image: string;
    try {
      // Act
      {
        await using second = await new SqlServer(options).start();
        image = second.image;
      }

      // Assert: a build in the record window shows in the record.
      const control = `zukhruf-testing-fts-control:${randomUUID()}`;
      try {
        await docker.images.build(
          { files: [{ path: 'Dockerfile', data: 'FROM busybox:1.37.0\n' }] },
          { t: control },
        );
        const sentinel = `zukhruf-testing-fts-sentinel:${randomUUID()}`;
        await docker.images.tag('busybox:1.37.0', sentinel);
        await docker.images.remove(sentinel);
        const names: string[] = [];
        await tagEvents.find((event: EngineApi.EventMessage) => {
          const name = event.Actor?.Attributes?.name;
          if (name === sentinel) return true;
          if (name !== undefined) names.push(name);
          return false;
        });
        assert.deepEqual(
          names.filter((name) => name === image || name === control),
          [control],
        );
      } finally {
        await docker.images.remove(control);
      }
    } finally {
      tagEvents.destroy();
    }
    const dockerfile = await readFile(
      new URL('sqlserver-full-text-search.Dockerfile', import.meta.url),
      'utf8',
    );
    assert.equal(
      image,
      `zukhruf-testing-sqlserver-fts:${hash('sha256', dockerfile).slice(0, 12)}`,
    );
  },
);
