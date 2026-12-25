import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import {
  SqlServerConnectionClosedError,
  SqlServerTableDoesNotExistError,
} from '../sqlserver/index.ts';
import { MssqlDataSource } from './index.ts';

// SQL Server 2025 crashes at start about once in 41 starts when an arm64
// engine emulates amd64 (#5469), so a test that runs it runs only where the
// engine runs amd64 natively, as on CI.
const emulation = await SqlServer.emulation({ environment: process.env });

/**
 * A first result set of 100,000 rows, then a wait of 30 s and an INSERT. The
 * server sends the rows only as fast as the reader takes them, so a reader
 * that stops after the first row stops the statement in its first result
 * set; a statement that ran on would reach the INSERT after 30 s.
 */
const slowAfterRows = `SELECT TOP (100000) @@SPID AS spid, REPLICATE(N'x', 200) AS filler
FROM sys.all_columns AS a CROSS JOIN sys.all_columns AS b;
WAITFOR DELAY '00:00:30';
INSERT INTO dbo.reached (id) VALUES (1)`;

test(
  'a stream gives the rows that query gives: those of the first result set',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    const sql =
      "SELECT n FROM (VALUES (1), (2)) AS t (n); SELECT 'later' AS word";

    // Act
    const rows = await Array.fromAsync(source.stream(sql, {}));

    // Assert
    assert.deepEqual(rows, [{ n: 1 }, { n: 2 }]);
    assert.deepEqual(rows, await source.query(sql, {}));
  },
);

test(
  'a statement that fails after its first result set rejects the stream, as it rejects query',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    const sql = 'SELECT 1 AS n; SELECT 2 AS m; SELECT missing FROM dbo.missing';

    // Act
    const streamed = Array.fromAsync(source.stream(sql, {}));

    // Assert
    await assert.rejects(streamed, SqlServerTableDoesNotExistError);
    await assert.rejects(
      source.query(sql, {}),
      SqlServerTableDoesNotExistError,
    );
  },
);

test(
  'a stream of 200,000 rows runs in a heap that cannot hold them',
  { skip: emulation },
  async () => {
    // Arrange: 200,000 strings of 250 characters take more than 48 MB.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    const reader = `
import { parentPort, workerData } from 'node:worker_threads';
const { MssqlDataSource } = await import(workerData.entry);
await using source = new MssqlDataSource(workerData.config);
let count = 0;
for await (const row of source.stream(
  "SELECT TOP (200000) REPLICATE(N'x', 250) AS filler FROM sys.all_columns AS a CROSS JOIN sys.all_columns AS b",
  {},
)) {
  if (row.filler.length === 250) count += 1;
}
parentPort.postMessage(count);
`;

    // Act: a thread whose heap holds at most 48 MB. A heap that runs out
    // ends it with ERR_WORKER_OUT_OF_MEMORY, which rejects the wait.
    await using worker = new Worker(
      new URL(`data:text/javascript,${encodeURIComponent(reader)}`),
      {
        workerData: {
          entry: pathToFileURL(join(import.meta.dirname, 'index.ts')).href,
          config: database.config,
        },
        resourceLimits: { maxOldGenerationSizeMb: 48 },
      },
    );
    const messages: unknown[] = [];
    worker.on('message', (message) => {
      messages.push(message);
    });
    const exit: unknown[] = await once(worker, 'exit');

    // Assert
    assert.deepEqual(messages, [200_000]);
    assert.deepEqual(exit, [0]);
  },
);

test(
  'a reader that leaves a stream early stops the statement on the server and frees the connection',
  { skip: emulation },
  async (t) => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource({
      ...database.config,
      pool: { max: 1 },
    });
    await using observer = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.reached (id int)', {});

    // Act
    let spid = 0;
    for await (const row of source.stream(slowAfterRows, {})) {
      spid = Number(row['spid']);
      break;
    }
    // The one connection comes back only when the request ended on the
    // server: well before the 30 s of a statement that ran on.
    await source.query('SELECT 1 AS one', {}, { signal: t.signal });

    // Assert
    assert.deepEqual(
      await observer.query(
        'SELECT session_id FROM sys.dm_exec_requests WHERE session_id = @spid',
        { spid },
      ),
      [],
    );
    assert.deepEqual(
      await observer.query('SELECT id FROM dbo.reached', {}),
      [],
    );
  },
);

test(
  'an abort while a reader reads a stream rejects with the reason and stops the statement on the server',
  { skip: emulation },
  async (t) => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource({
      ...database.config,
      pool: { max: 1 },
    });
    await using observer = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.reached (id int)', {});
    const controller = new AbortController();
    const reason = new Error('the caller left');

    // Act
    const read = async () => {
      for await (const _row of source.stream(
        slowAfterRows,
        {},
        { signal: controller.signal },
      ))
        controller.abort(reason);
    };

    // Assert
    await assert.rejects(read(), (error) => error === reason);
    await source.query('SELECT 1 AS one', {}, { signal: t.signal });
    assert.deepEqual(
      await observer.query('SELECT id FROM dbo.reached', {}),
      [],
    );
  },
);

test(
  'a stream in a transaction runs on its session and sees its rows that are not committed yet',
  { skip: emulation },
  async (t) => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.items (id int)', {});
    let seen: unknown;

    // Act: a stream on another session would wait for the locks of the
    // INSERT until the signal ends it.
    await source.transaction(
      async (transaction) => {
        await transaction.query(
          'INSERT INTO dbo.items (id) VALUES (1), (2)',
          {},
        );
        seen = await Array.fromAsync(
          transaction.stream('SELECT id FROM dbo.items ORDER BY id', {}),
        );
      },
      { signal: t.signal },
    );

    // Assert
    assert.deepEqual(seen, [{ id: 1 }, { id: 2 }]);
  },
);

test(
  'a reader that leaves a stream of a transaction early stops the statement, and the server rolls the transaction back',
  { skip: emulation },
  async (t) => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.reached (id int)', {});
    await source.query('CREATE TABLE dbo.items (id int)', {});

    // Act: under XACT_ABORT ON the cancel of the statement rolls back the
    // transaction, so the next call rejects.
    const outcome = source.transaction(
      async (transaction) => {
        await transaction.query('INSERT INTO dbo.items (id) VALUES (1)', {});
        for await (const _row of transaction.stream(slowAfterRows, {})) break;
        await transaction.query('SELECT 1 AS one', {});
      },
      { signal: t.signal },
    );

    // Assert
    await assert.rejects(outcome, TypeError);
    assert.deepEqual(await source.query('SELECT id FROM dbo.items', {}), []);
    assert.deepEqual(await source.query('SELECT id FROM dbo.reached', {}), []);
  },
);

test(
  'a call of a transaction inside the loop of its own stream rejects with a TypeError, where it would wait for the stream forever',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    let inside: PromiseSettledResult<unknown>[] = [];

    // Act
    await source.transaction(async (transaction) => {
      for await (const _row of transaction.stream('SELECT 1 AS n', {}))
        inside = await Promise.allSettled([
          transaction.query('SELECT 2 AS m', {}),
          Array.fromAsync(transaction.stream('SELECT 3 AS k', {})),
        ]);
    });

    // Assert
    assert.equal(inside.length, 2);
    for (const call of inside) {
      assert.equal(call.status, 'rejected');
      assert.ok(call.reason instanceof TypeError);
    }
  },
);

test(
  'a session that the server kills while a reader still reads its stream rejects the stream with SqlServerConnectionClosedError',
  { skip: emulation },
  async (t) => {
    // Arrange: the server sends the 200 rows at once and ends the statement,
    // while the stream holds all but the first behind the reader.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await using killer = new MssqlDataSource(database.config);
    let killed = false;
    const gone = (spid: number, view: string) =>
      waitFor(
        async () =>
          assert.deepEqual(
            await killer.query(
              `SELECT session_id FROM sys.${view} WHERE session_id = @spid`,
              { spid },
            ),
            [],
          ),
        { signal: t.signal },
      );

    // Act: the reader takes the next row only after the server closed the
    // connection of the session.
    const read = async () => {
      for await (const row of source.stream(
        "SELECT TOP (200) @@SPID AS spid, REPLICATE(N'x', 100) AS filler FROM sys.all_columns",
        {},
      )) {
        if (killed) continue;
        killed = true;
        const spid = Number(row['spid']);
        await gone(spid, 'dm_exec_requests');
        await killer.query(`KILL ${spid}`, {});
        await gone(spid, 'dm_exec_connections');
      }
    };

    // Assert: an exception that escapes the driver fails the test too.
    await assert.rejects(read(), SqlServerConnectionClosedError);
  },
);
