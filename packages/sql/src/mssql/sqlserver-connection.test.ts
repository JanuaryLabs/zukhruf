import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';

import { Latch, untilAborted } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import {
  SqlServerConnectionClosedError,
  type SqlServerQueryable,
  type SqlServerTransaction,
  SqlServerTransactionAlreadyClosedError,
} from '../sqlserver/index.ts';
import { MssqlDataSource } from './index.ts';

// SQL Server 2025 crashes at start about once in 41 starts when an arm64
// engine emulates amd64 (#5469), so a test that runs it runs only where the
// engine runs amd64 natively, as on CI.
const emulation = await SqlServer.emulation({ environment: process.env });

async function spid(queryable: SqlServerQueryable): Promise<number> {
  const [row] = await queryable.query('SELECT @@SPID AS spid', {});
  return Number(row?.['spid']);
}

/** The server's id of the connection of the session: unlike a SPID, which the server gives again to a later session, no other connection has it. */
const CONNECTION_ID =
  'SELECT connection_id FROM sys.dm_exec_connections WHERE session_id = @@SPID';

async function connectionId(queryable: SqlServerQueryable): Promise<unknown> {
  const [row] = await queryable.query(CONNECTION_ID, {});
  return row?.['connection_id'];
}

test(
  'batch gives the rows of each result set of an ad hoc batch',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await using connection = await source.reserve();

    // Act
    const sets = await connection.batch(
      'SELECT 1 AS one; SELECT 2 AS two UNION ALL SELECT 3; DECLARE @none int;',
    );

    // Assert
    assert.deepEqual(
      sets.map((rows) => rows.map((row) => ({ ...row }))),
      [[{ one: 1 }], [{ two: 2 }, { two: 3 }]],
    );
  },
);

test(
  'EXECUTE AS … WITH NO REVERT and a SET option that batch ran hold for the query, the stream and the transaction of the connection, and not for a query of the data source',
  { skip: emulation },
  async () => {
    // Arrange: a pool of 2, so a query of the data source runs on the other connection.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using login = await database.login();
    await using source = new MssqlDataSource({
      ...database.config,
      pool: { max: 2 },
    });
    await using connection = await source.reserve();
    await connection.batch(
      `EXECUTE AS LOGIN = N'${login.user}' WITH NO REVERT`,
    );
    await connection.batch('SET LOCK_TIMEOUT 1234');
    const session =
      'SELECT SUSER_SNAME() AS login, @@LOCK_TIMEOUT AS lockTimeout';

    // Act
    const queried = await connection.query(session, {});
    const streamed = await Array.fromAsync(connection.stream(session, {}));
    const inTransaction = await connection.transaction(async (transaction) =>
      transaction.query(session, {}),
    );
    const other = await source.query(session, {});

    // Assert
    const held = [{ login: login.user, lockTimeout: 1234 }];
    assert.deepEqual(queried, held);
    assert.deepEqual(streamed, held);
    assert.deepEqual(inTransaction, held);
    assert.deepEqual(other, [{ login: database.config.user, lockTimeout: -1 }]);
  },
);

test(
  'release resets the session: the next borrower of the connection sees no SET option and no #temp table of a batch, and XACT_ABORT is ON',
  { skip: emulation },
  async () => {
    // Arrange: a pool of 1, so the next call gets the connection that went back.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource({
      ...database.config,
      pool: { max: 1 },
    });
    await using connection = await source.reserve();
    const reserved = await connectionId(connection);
    await connection.batch(
      'SET LOCK_TIMEOUT 1234; SET XACT_ABORT OFF; CREATE TABLE #staged (id int);',
    );

    // Act
    await connection.release();

    // Assert
    const [next] = await source.query(
      `SELECT (${CONNECTION_ID}) AS connection, @@LOCK_TIMEOUT AS lockTimeout, OBJECT_ID('tempdb..#staged') AS staged, CAST(@@OPTIONS & 16384 AS bit) AS xactAbort`,
      {},
    );
    assert.deepEqual(next, {
      connection: reserved,
      lockTimeout: -1,
      staged: null,
      xactAbort: true,
    });
  },
);

test(
  'release of a connection whose session the server cannot reset destroys it, and the next borrower gets a working connection',
  { skip: emulation },
  async () => {
    // Arrange: a pool of 1, so the next call gets the connection that went back.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using login = await database.login();
    await using source = new MssqlDataSource({
      ...database.config,
      pool: { max: 1 },
    });
    await using connection = await source.reserve();
    await connection.batch(
      `EXECUTE AS LOGIN = N'${login.user}' WITH NO REVERT`,
    );

    // Act
    await connection.release();

    // Assert
    assert.deepEqual(await source.query('SELECT SUSER_SNAME() AS login', {}), [
      { login: database.config.user },
    ]);
  },
);

test(
  'release while a statement runs destroys the connection: the call rejects with SqlServerConnectionClosedError, and the next borrower gets another session',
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
    await using connection = await source.reserve();
    const reserved = await spid(connection);
    const reservedConnection = await connectionId(connection);
    const running = connection.query("WAITFOR DELAY '00:01:00'", {});
    running.catch(() => {});
    await waitFor(
      async () =>
        assert.equal(
          (
            await observer.query(
              "SELECT 1 AS waiting FROM sys.dm_exec_requests WHERE session_id = @spid AND wait_type = 'WAITFOR'",
              { spid: reserved },
            )
          ).length,
          1,
        ),
      { signal: t.signal },
    );

    // Act
    await connection.release();

    // Assert
    await assert.rejects(running, SqlServerConnectionClosedError);
    assert.notEqual(
      await untilAborted(connectionId(source), t.signal),
      reservedConnection,
    );
  },
);

test(
  'release while a transaction is open destroys the connection: the transaction rejects with SqlServerConnectionClosedError, and the next borrower gets another session',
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
    await source.query('CREATE TABLE dbo.messages (id int)', {});
    await using connection = await source.reserve();
    const reserved = await connectionId(connection);
    const written = new Latch();
    const held = new Latch();
    const transaction = connection.transaction(async (open) => {
      await open.query('INSERT INTO dbo.messages (id) VALUES (1)', {});
      written.open();
      await held.wait();
    });
    transaction.catch(() => {});
    await untilAborted(written.wait(), t.signal);

    try {
      // Act
      await connection.release();
    } finally {
      held.open();
    }

    // Assert
    await assert.rejects(transaction, SqlServerConnectionClosedError);
    const [next] = await untilAborted(
      source.query(
        `SELECT (${CONNECTION_ID}) AS connection, (SELECT count(*) FROM dbo.messages) AS messages`,
        {},
      ),
      t.signal,
    );
    assert.notEqual(next?.['connection'], reserved);
    assert.equal(next?.['messages'], 0);
  },
);

test(
  'a statement and a stream of a transaction of the connection after its commit reject with SqlServerTransactionAlreadyClosedError, and do not run on the session',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int)', {});
    await using connection = await source.reserve();
    const views: SqlServerTransaction[] = [];
    await connection.transaction(async (transaction) => {
      views.push(transaction);
      await transaction.query('INSERT INTO dbo.messages (id) VALUES (1)', {});
    });
    const [ended] = views;
    assert.ok(ended);
    const late = 'INSERT INTO dbo.messages (id) VALUES (2)';

    // Act
    const calls = await Promise.allSettled([
      ended.query(late, {}),
      Array.fromAsync(ended.stream(late, {})),
    ]);

    // Assert
    assert.deepEqual(
      await connection.query('SELECT id FROM dbo.messages', {}),
      [{ id: 1 }],
    );
    for (const call of calls) {
      assert.equal(call.status, 'rejected');
      assert.ok(call.reason instanceof SqlServerTransactionAlreadyClosedError);
    }
  },
);

test(
  'ended aborts with SqlServerConnectionClosedError when the server kills the session',
  { skip: emulation },
  async (t) => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await using killer = new MssqlDataSource(database.config);
    await using connection = await source.reserve();
    const ended = once(connection.ended, 'abort', { signal: t.signal });

    // Act
    await killer.query(`KILL ${await spid(connection)}`, {});

    // Assert
    await ended;
    assert.ok(
      connection.ended.reason instanceof SqlServerConnectionClosedError,
    );
    await assert.rejects(
      connection.query('SELECT 1 AS one', {}),
      (error) => error === connection.ended.reason,
    );
  },
);

test(
  'an abort while reserve waits for the only connection rejects with the reason, and the connection goes back to the pool when its borrower releases it',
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
    await using holder = await source.reserve();
    const controller = new AbortController();
    const reason = new Error('the caller left');
    const waiting = source.reserve({ signal: controller.signal });
    // mssql answers the connect of a connected pool on setImmediate
    // (mssql/lib/base/connection-pool.js:531-534), so the abort lands after
    // the call left the connect and waits in the pool.
    await setImmediate();
    await setImmediate();

    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(waiting, (error) => error === reason);
    await holder.release();
    assert.deepEqual(
      await untilAborted(source.query('SELECT 1 AS one', {}), t.signal),
      [{ one: 1 }],
    );
  },
);

test(
  'a call after release or destroy rejects with SqlServerConnectionClosedError and reaches no server: the next borrower of the connection sees no SET option of it',
  { skip: emulation },
  async () => {
    // Arrange: a pool of 1, so the next call gets the connection that went back.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource({
      ...database.config,
      pool: { max: 1 },
    });
    await using destroyed = await source.reserve();
    destroyed.destroy();
    await using released = await source.reserve();
    await released.release();
    const set = 'SET LOCK_TIMEOUT 4321';

    // Act
    const calls = [released, destroyed].flatMap((connection) => [
      connection.batch(set),
      connection.query('SELECT 1 AS one', {}),
      connection.transaction(async (transaction) =>
        transaction.query('SELECT 1 AS one', {}),
      ),
    ]);

    // Assert
    for (const call of calls)
      await assert.rejects(call, SqlServerConnectionClosedError);
    assert.deepEqual(
      await source.query('SELECT @@LOCK_TIMEOUT AS lockTimeout', {}),
      [{ lockTimeout: -1 }],
    );
  },
);
