import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, createServer } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { TLSSocket } from 'node:tls';

import mssql from 'mssql';
import { Connection, Request, RequestError } from 'tedious';

import { Latch, untilAborted } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { SqlServer, type SqlServerDatabase } from '@zukhruf/testing/sqlserver';

import {
  SqlServerAuthenticationFailedError,
  SqlServerCheckConstraintViolationError,
  SqlServerColumnNotFoundError,
  SqlServerConnectionClosedError,
  SqlServerDatabaseAlreadyExistsError,
  SqlServerDatabaseDoesNotExistError,
  SqlServerDatabaseNotReachableError,
  SqlServerError,
  SqlServerForeignKeyConstraintViolationError,
  SqlServerInconsistentColumnDataError,
  SqlServerInvalidInputValueError,
  SqlServerLengthMismatchError,
  SqlServerLockTimeoutError,
  SqlServerNullConstraintViolationError,
  SqlServerPermissionDeniedError,
  type SqlServerQueryable,
  SqlServerTableDoesNotExistError,
  SqlServerTransactionAlreadyClosedError,
  SqlServerTransactionWriteConflictError,
  SqlServerUniqueConstraintViolationError,
  SqlServerValueOutOfRangeError,
  mapDriverError,
  quoteIdentifier,
} from '../sqlserver/index.ts';
import { MssqlDataSource, type MssqlTransaction } from './index.ts';
import { endTlsWithConnection } from './mssql-tls.ts';

// SQL Server 2025 crashes at start about once in 41 starts when an arm64
// engine emulates amd64 (#5469), so a test that runs it runs only where the
// engine runs amd64 natively, as on CI.
const emulation = await SqlServer.emulation({ environment: process.env });

test(
  'a SET option and a #temp table of one query are gone at the next query on the same session',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource({
      ...database.config,
      pool: { max: 1 },
    });

    // Act
    const [first] = await source.query(
      'SET LOCK_TIMEOUT 1234; CREATE TABLE #staged (id int); SELECT @@SPID AS spid, @@LOCK_TIMEOUT AS lockTimeout',
      {},
    );
    const [next] = await source.query(
      "SELECT @@SPID AS spid, @@LOCK_TIMEOUT AS lockTimeout, OBJECT_ID('tempdb..#staged') AS staged",
      {},
    );

    // Assert
    assert.deepEqual(first, { spid: next?.['spid'], lockTimeout: 1234 });
    assert.deepEqual(next, {
      spid: first['spid'],
      lockTimeout: -1,
      staged: null,
    });
  },
);

test(
  'a session that the server kills during a transaction rejects with SqlServerConnectionClosedError, and the rest of the work runs on no other session',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await using killer = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int)', {});

    // Act
    const outcome = source.transaction(async (transaction) => {
      const [row] = await transaction.query('SELECT @@SPID AS spid', {});
      await killer.query(`KILL ${Number(row?.['spid'])}`, {});
      await transaction.query('INSERT INTO dbo.messages (id) VALUES (1)', {});
    });

    // Assert
    await assert.rejects(outcome, SqlServerConnectionClosedError);
    assert.deepEqual(await killer.query('SELECT id FROM dbo.messages', {}), []);
  },
);

test(
  'a session that the server kills under a running query of a transaction rejects with SqlServerConnectionClosedError',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await using killer = new MssqlDataSource(database.config);

    // Act
    const outcome = source.transaction(async (transaction) => {
      const [row] = await transaction.query('SELECT @@SPID AS spid', {});
      const spid = Number(row?.['spid']);
      const running = transaction.query("WAITFOR DELAY '00:00:30'", {});
      // It rejects while the loop below still polls; the await at the end
      // takes that rejection.
      running.catch(() => {});
      // The KILL must land while the server runs the WAITFOR of this session.
      for (;;) {
        const waiting = await killer.query(
          "SELECT 1 AS waiting FROM sys.dm_exec_requests WHERE session_id = @spid AND wait_type = 'WAITFOR'",
          { spid },
        );
        if (waiting.length > 0) break;
      }
      await killer.query(`KILL ${spid}`, {});
      await running;
    });

    // Assert
    await assert.rejects(outcome, SqlServerConnectionClosedError);
  },
);

/** The three calls that wait for a connection before they send. */
const calls: readonly {
  readonly call: string;
  readonly start: (
    source: MssqlDataSource,
    signal: AbortSignal,
  ) => Promise<unknown>;
}[] = [
  {
    call: 'query()',
    start: (source, signal) => source.query('SELECT 1 AS one', {}, { signal }),
  },
  {
    call: 'transaction()',
    start: (source, signal) => source.transaction(async () => {}, { signal }),
  },
  {
    call: 'stream()',
    start: (source, signal) =>
      Array.fromAsync(source.stream('SELECT 1 AS one', {}, { signal })),
  },
];

void test.each(calls, ({ call, start }) =>
  test(
    `an abort while ${call} waits for the only connection, which a transaction holds, rejects with the reason before the transaction lets it go`,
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
      const holds = new Latch();
      const held = new Latch();
      const holding = source.transaction(async () => {
        holds.open();
        await held.wait();
      });
      const controller = new AbortController();
      const reason = new Error('the caller left');

      try {
        await untilAborted(holds.wait(), t.signal);

        // Act
        const waiting = start(source, controller.signal);
        // mssql answers the connect of a connected pool on setImmediate
        // (mssql/lib/base/connection-pool.js:531-534), so the abort lands
        // after the call left the connect wait.
        await setImmediate();
        controller.abort(reason);

        // Assert: the transaction lets the connection go only in the finally
        // block, so a call that waited for it would stop the test here.
        await assert.rejects(
          untilAborted(waiting, t.signal),
          (error) => error === reason,
        );
      } finally {
        held.open();
        await holding;
      }
    },
  ),
);

void test.each(calls, ({ call, start }) =>
  test(`an abort while ${call} waits for the login rejects with the reason`, async (t) => {
    // Arrange: a listener that takes the connection and never answers, so
    // the login waits for mssql's connectionTimeout of 15 seconds.
    const sockets: Socket[] = [];
    const silent = createServer((socket) => {
      sockets.push(socket);
    });
    silent.listen(0, '127.0.0.1');
    await once(silent, 'listening', { signal: t.signal });
    const address = silent.address();
    if (typeof address !== 'object' || address === null)
      throw new TypeError('The server listens on no port');
    const source = new MssqlDataSource({
      server: '127.0.0.1',
      port: address.port,
      options: { encrypt: false, trustServerCertificate: true },
    });
    const controller = new AbortController();
    const reason = new Error('the caller left');

    try {
      // Act
      const reached = once(silent, 'connection', { signal: t.signal });
      const waiting = start(source, controller.signal);
      await reached;
      controller.abort(reason);

      // Assert: a call that waited for the login would reject with
      // SqlServerDatabaseNotReachableError after the timeout.
      await assert.rejects(waiting, (error) => error === reason);
    } finally {
      for (const socket of sockets) socket.destroy();
      await source[Symbol.asyncDispose]();
      await silent[Symbol.asyncDispose]();
    }
  }),
);

test(
  'an abort of a running query stops it on the server',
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
    const [row] = await source.query('SELECT @@SPID AS spid', {});
    const spid = Number(row?.['spid']);
    const controller = new AbortController();
    const reason = new Error('the caller left');

    // Act
    const running = source.query(
      "WAITFOR DELAY '00:00:30'; INSERT INTO dbo.reached (id) VALUES (1)",
      {},
      { signal: controller.signal },
    );
    // The abort must land while the server runs the WAITFOR of this session.
    await waitFor(
      async () =>
        assert.deepEqual(
          await observer.query(
            "SELECT 1 AS waiting FROM sys.dm_exec_requests WHERE session_id = @spid AND wait_type = 'WAITFOR'",
            { spid },
          ),
          [{ waiting: 1 }],
        ),
      { signal: t.signal },
    );
    controller.abort(reason);
    await assert.rejects(running, (error) => error === reason);
    // The one connection comes back only when the request ended on the server.
    await source.query('SELECT 1 AS one', {}, { signal: t.signal });

    // Assert: the server stopped the batch in its WAITFOR; a request that ran
    // on would have reached the INSERT after 30 seconds.
    assert.deepEqual(
      await observer.query('SELECT id FROM dbo.reached', {}),
      [],
    );
  },
);

/** A case whose statement the server refuses on its own session. */
const statement =
  (sql: string) =>
  (source: MssqlDataSource): Promise<unknown> =>
    source.query(sql, {});

// One mapped number has no case: 5828 needs the server's limit of user
// connections, which a test cannot set without a restart of the shared server.
void test.each<{
  readonly Kind: typeof SqlServerError;
  readonly number: number;
  readonly act: (
    source: MssqlDataSource,
    database: SqlServerDatabase,
  ) => Promise<unknown>;
}>(
  [
    {
      Kind: SqlServerUniqueConstraintViolationError,
      number: 2627,
      act: statement(
        'CREATE TABLE #t (id int PRIMARY KEY); INSERT INTO #t VALUES (1), (1)',
      ),
    },
    {
      Kind: SqlServerUniqueConstraintViolationError,
      number: 2601,
      act: statement(
        'CREATE TABLE #t (id int); CREATE UNIQUE INDEX unique_id ON #t (id); INSERT INTO #t VALUES (1), (1)',
      ),
    },
    {
      Kind: SqlServerUniqueConstraintViolationError,
      number: 1505,
      act: statement(
        'CREATE TABLE #t (id int); INSERT INTO #t VALUES (1), (1); CREATE UNIQUE INDEX unique_id ON #t (id)',
      ),
    },
    {
      Kind: SqlServerCheckConstraintViolationError,
      number: 547,
      act: statement(
        'CREATE TABLE #t (v int CHECK (v > 0)); INSERT INTO #t VALUES (0)',
      ),
    },
    {
      Kind: SqlServerForeignKeyConstraintViolationError,
      number: 547,
      act: statement(
        'CREATE TABLE dbo.parent (id int PRIMARY KEY); CREATE TABLE dbo.child (parent_id int REFERENCES dbo.parent (id)); INSERT INTO dbo.child VALUES (1)',
      ),
    },
    {
      Kind: SqlServerNullConstraintViolationError,
      number: 515,
      act: statement(
        'CREATE TABLE #t (v int NOT NULL); INSERT INTO #t VALUES (NULL)',
      ),
    },
    {
      Kind: SqlServerTableDoesNotExistError,
      number: 208,
      act: statement('SELECT * FROM dbo.missing_table'),
    },
    {
      Kind: SqlServerColumnNotFoundError,
      number: 207,
      act: statement('SELECT missing_column FROM sys.objects'),
    },
    {
      Kind: SqlServerTransactionWriteConflictError,
      number: 1205,
      act: async (source, database) => {
        await source.query(
          'CREATE TABLE dbo.pair (id int PRIMARY KEY, v int); INSERT INTO dbo.pair VALUES (1, 0), (2, 0)',
          {},
        );
        await using other = new MssqlDataSource(database.config);
        const first = new Latch();
        const second = new Latch();
        // Each transaction takes one row, then the row that the other took.
        await Promise.all([
          source.transaction(async (transaction) => {
            await transaction.query(
              'UPDATE dbo.pair SET v = 1 WHERE id = 1',
              {},
            );
            first.open();
            await second.wait();
            await transaction.query(
              'UPDATE dbo.pair SET v = 1 WHERE id = 2',
              {},
            );
          }),
          other.transaction(async (transaction) => {
            await transaction.query(
              'UPDATE dbo.pair SET v = 2 WHERE id = 2',
              {},
            );
            second.open();
            await first.wait();
            await transaction.query(
              'UPDATE dbo.pair SET v = 2 WHERE id = 1',
              {},
            );
          }),
        ]);
      },
    },
    {
      Kind: SqlServerAuthenticationFailedError,
      number: 18456,
      act: statement("RAISERROR(18456, 14, 1, 6, N'nobody', 0, N'', 0, N'')"),
    },
    // A test cannot lock a login out or let its password expire: both follow
    // the password policy of the host (a count of failed logins, a maximum
    // age), which a test does not set. The server raises their messages.
    {
      Kind: SqlServerAuthenticationFailedError,
      number: 18486,
      act: statement("RAISERROR(18486, 14, 1, 6, N'nobody', 0, N'')"),
    },
    {
      Kind: SqlServerAuthenticationFailedError,
      number: 18487,
      act: statement("RAISERROR(18487, 14, 1, 6, N'nobody', 0, N'')"),
    },
    {
      Kind: SqlServerDatabaseAlreadyExistsError,
      number: 1801,
      act: statement(
        "DECLARE @name sysname = DB_NAME(); EXEC (N'CREATE DATABASE ' + @name)",
      ),
    },
    {
      Kind: SqlServerLengthMismatchError,
      number: 2628,
      act: statement(
        "CREATE TABLE #t (v varchar(2)); INSERT INTO #t VALUES ('abc')",
      ),
    },
    {
      Kind: SqlServerInconsistentColumnDataError,
      number: 8169,
      act: statement("SELECT CAST('x' AS uniqueidentifier) AS id"),
    },
    {
      Kind: SqlServerInvalidInputValueError,
      number: 8114,
      act: statement("SELECT CAST(N'1.5' AS bigint) AS v"),
    },
    {
      Kind: SqlServerInvalidInputValueError,
      number: 245,
      act: statement("SELECT CAST(N'1.5' AS bit) AS v"),
    },
    {
      Kind: SqlServerInvalidInputValueError,
      number: 241,
      act: statement("SELECT CAST(N'nope' AS date) AS v"),
    },
    {
      Kind: SqlServerError,
      number: 206,
      act: statement(
        'CREATE TABLE #t (v datetimeoffset); INSERT INTO #t VALUES (CAST(1 AS bigint))',
      ),
    },
    {
      Kind: SqlServerValueOutOfRangeError,
      number: 220,
      act: statement('SELECT CAST(300 AS tinyint) AS small'),
    },
    {
      Kind: SqlServerLockTimeoutError,
      number: 1222,
      act: async (source, database) => {
        await source.query(
          'CREATE TABLE dbo.held (id int PRIMARY KEY, v int); INSERT INTO dbo.held VALUES (1, 0)',
          {},
        );
        await using other = new MssqlDataSource(database.config);
        await source.transaction(async (holder) => {
          await holder.query('UPDATE dbo.held SET v = 1 WHERE id = 1', {});
          await other.query(
            'SET LOCK_TIMEOUT 0; UPDATE dbo.held SET v = 2 WHERE id = 1',
            {},
          );
        });
      },
    },
    {
      Kind: SqlServerPermissionDeniedError,
      number: 229,
      act: statement(
        "CREATE TABLE dbo.secret (id int); CREATE USER reader WITHOUT LOGIN; DENY SELECT ON dbo.secret TO reader; EXECUTE AS USER = 'reader'; SELECT id FROM dbo.secret",
      ),
    },
    {
      Kind: SqlServerPermissionDeniedError,
      number: 230,
      act: statement(
        "CREATE TABLE dbo.secret (id int, code int); CREATE USER reader WITHOUT LOGIN; GRANT SELECT ON dbo.secret TO reader; DENY SELECT ON dbo.secret (code) TO reader; EXECUTE AS USER = 'reader'; SELECT code FROM dbo.secret",
      ),
    },
    {
      Kind: SqlServerPermissionDeniedError,
      number: 262,
      act: statement(
        "CREATE USER reader WITHOUT LOGIN; EXECUTE AS USER = 'reader'; CREATE TABLE dbo.refused (id int)",
      ),
    },
    {
      Kind: SqlServerPermissionDeniedError,
      number: 297,
      act: statement(
        "EXEC (N'CREATE SCHEMA reports'); EXEC (N'CREATE VIEW reports.v AS SELECT 1 AS a'); CREATE USER reader WITHOUT LOGIN; ALTER ROLE db_owner ADD MEMBER reader; DENY ALTER ON SCHEMA::reports TO reader; EXECUTE AS USER = 'reader'; EXEC sp_refreshview N'reports.v'",
      ),
    },
    {
      // SQL Server 2022 and later send 300 and then 297.
      Kind: SqlServerPermissionDeniedError,
      number: 300,
      act: async (_source, database) => {
        await using login = await database.login();
        await using reader = new MssqlDataSource(login.config);
        await reader.query('SELECT cpu_count FROM sys.dm_os_sys_info', {});
      },
    },
    {
      Kind: SqlServerError,
      number: 50000,
      act: statement("RAISERROR('a message of the host', 16, 1)"),
    },
  ],
  ({ Kind, number, act }) =>
    test(
      `server error ${number} rejects with ${Kind.name}`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        await using source = new MssqlDataSource(database.config);

        // Act
        const outcome = act(source, database);

        // Assert
        await assert.rejects(outcome, (error) => {
          assert.ok(error instanceof Kind);
          assert.equal(error.name, Kind.name);
          assert.equal(error.number, number);
          return true;
        });
      },
    ),
);

// 3971 has no case: it needs a transaction that the server fails to resume,
// which a session of this client does not make.
void test.each(
  [
    { number: 3902, sql: 'COMMIT TRANSACTION' },
    { number: 3903, sql: 'ROLLBACK TRANSACTION' },
  ],
  ({ number, sql }) =>
    test(
      `server error ${number} rejects with SqlServerTransactionAlreadyClosedError, which is no SqlServerError and whose cause holds the number`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        await using source = new MssqlDataSource(database.config);

        // Act
        const outcome = source.query(sql, {});

        // Assert
        await assert.rejects(outcome, (error) => {
          assert.ok(!(error instanceof SqlServerError));
          assert.ok(error instanceof SqlServerTransactionAlreadyClosedError);
          assert.equal(error.name, 'SqlServerTransactionAlreadyClosedError');
          assert.ok(error.cause instanceof mssql.RequestError);
          assert.equal(error.cause.number, number);
          return true;
        });
      },
    ),
);

test(
  'a Date with milliseconds that DateTime would round comes back as it went',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    const at = new Date('2026-12-10T10:00:00.001Z');

    // Act
    const rows = await source.query(
      "SELECT @at AS at, CAST(SQL_VARIANT_PROPERTY(@at, 'BaseType') AS sysname) AS type, CAST(SQL_VARIANT_PROPERTY(@at, 'Scale') AS int) AS scale",
      { at },
    );

    // Assert
    assert.deepEqual(rows, [{ at, type: 'datetime2', scale: 7 }]);
  },
);

test(
  'a statement that the server answers with two errors rejects with the class and the number of the first, and its cause keeps both',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query(
      'CREATE TABLE dbo.codes (code int); INSERT INTO dbo.codes VALUES (1), (1)',
      {},
    );

    // Act: SQL Server sends 1505, the duplicate key, then 1750, "Could not
    // create constraint or index".
    const outcome = source.query(
      'ALTER TABLE dbo.codes ADD CONSTRAINT unique_code UNIQUE (code)',
      {},
    );

    // Assert
    await assert.rejects(outcome, (error) => {
      assert.ok(error instanceof SqlServerUniqueConstraintViolationError);
      assert.equal(error.number, 1505);
      assert.match(error.message, /duplicate key/);
      const { cause } = error;
      assert.ok(cause instanceof Object);
      assert.ok('number' in cause);
      assert.ok('precedingErrors' in cause);
      assert.ok(Array.isArray(cause.precedingErrors));
      assert.deepEqual(
        [
          ...cause.precedingErrors.map(
            (preceding: { readonly number: number }) => preceding.number,
          ),
          cause.number,
        ],
        [1505, 1750],
      );
      return true;
    });
  },
);

test(
  'a bigint above 2^53 binds as an exact BIGINT and comes back with every digit',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    const id = 2n ** 53n + 1n;

    // Act
    const rows = await source.query(
      "SELECT @id AS id, CAST(SQL_VARIANT_PROPERTY(@id, 'BaseType') AS sysname) AS type",
      { id },
    );

    // Assert: tedious reads a BIGINT column as its decimal digits.
    assert.deepEqual(rows, [{ id: '9007199254740993', type: 'bigint' }]);
  },
);

test(
  'a duplicate key rolls the whole transaction back and rejects with the error of the statement',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int PRIMARY KEY)', {});
    await source.query('INSERT INTO dbo.messages (id) VALUES (1)', {});
    const insert = 'INSERT INTO dbo.messages (id) VALUES (@id)';

    // Act
    const outcome = source.transaction(async (transaction) => {
      await transaction.query(insert, { id: 2 });
      await transaction.query(insert, { id: 1 });
    });

    // Assert
    await assert.rejects(outcome, (error) => {
      assert.ok(error instanceof SqlServerUniqueConstraintViolationError);
      assert.equal(error.number, 2627);
      return true;
    });
    assert.deepEqual(await source.query('SELECT id FROM dbo.messages', {}), [
      { id: 1 },
    ]);
  },
);

test(
  'a statement of a transaction with a signal that already aborted rejects with its reason, and the server never runs it',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int)', {});
    const reason = new Error('the caller left');
    const outcomes: unknown[] = [];

    // Act: the work catches the rejection, so the transaction commits.
    await source.transaction(async (transaction) => {
      try {
        await transaction.query(
          'INSERT INTO dbo.messages (id) VALUES (@id)',
          { id: 1 },
          { signal: AbortSignal.abort(reason) },
        );
      } catch (error) {
        outcomes.push(error);
      }
    });

    // Assert
    assert.deepEqual(outcomes, [reason]);
    assert.deepEqual(await source.query('SELECT id FROM dbo.messages', {}), []);
  },
);

test(
  'work that catches the error that doomed its transaction still gets that error from transaction()',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int PRIMARY KEY)', {});
    const insert = 'INSERT INTO dbo.messages (id) VALUES (@id)';
    const caught: unknown[] = [];

    // Act
    const outcome = source.transaction(async (transaction) => {
      await transaction.query(insert, { id: 1 });
      for (const id of [1, 2])
        await transaction.query(insert, { id }).catch((error: unknown) => {
          caught.push(error);
        });
    });

    // Assert
    await assert.rejects(outcome, SqlServerUniqueConstraintViolationError);
    assert.equal(caught.length, 2);
    assert.equal(caught[1], caught[0]);
    assert.deepEqual(await source.query('SELECT id FROM dbo.messages', {}), []);
  },
);

const insert = 'INSERT INTO dbo.messages (id) VALUES (@id)';

async function storedIds(source: MssqlDataSource): Promise<unknown[]> {
  const rows = await source.query(
    'SELECT id FROM dbo.messages ORDER BY id',
    {},
  );
  return rows.map((row) => row['id']);
}

test(
  'work that catches the abort of one of its statements still gets the reason of that signal from transaction(), and stores nothing',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int PRIMARY KEY)', {});
    const reasons: unknown[] = [];

    // Act: under XACT_ABORT ON the cancel of the statement rolls back the
    // transaction.
    const outcome = source.transaction(async (transaction) => {
      await transaction.query(insert, { id: 1 });
      const signal = AbortSignal.timeout(1000);
      await assert.rejects(
        transaction.query("WAITFOR DELAY '00:00:30'", {}, { signal }),
        (error) => error === signal.reason,
      );
      reasons.push(signal.reason);
    });

    // Assert
    await assert.rejects(outcome, (error) => {
      assert.equal(error, reasons[0]);
      assert.ok(error instanceof DOMException);
      assert.equal(error.name, 'TimeoutError');
      return true;
    });
    assert.deepEqual(await storedIds(source), []);
  },
);

test(
  'of two transactions in a deadlock, whose works catch every failure, the victim rejects with SqlServerTransactionWriteConflictError and the other commits',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query(
      'CREATE TABLE dbo.pair (id int PRIMARY KEY, v int); INSERT INTO dbo.pair VALUES (1, 0), (2, 0)',
      {},
    );
    const update = 'UPDATE dbo.pair SET v = @v WHERE id = @id';
    const first = new Latch();
    const second = new Latch();
    const caught: unknown[] = [];
    const keep = (error: unknown): void => {
      caught.push(error);
    };

    // Act: each transaction takes one row, then the row that the other took.
    const outcomes = await Promise.allSettled([
      source.transaction(async (transaction) => {
        await transaction.query(update, { v: 1, id: 1 });
        first.open();
        await second.wait();
        await transaction.query(update, { v: 1, id: 2 }).catch(keep);
        return 1;
      }),
      source.transaction(async (transaction) => {
        await transaction.query(update, { v: 2, id: 2 });
        second.open();
        await first.wait();
        await transaction.query(update, { v: 2, id: 1 }).catch(keep);
        return 2;
      }),
    ]);

    // Assert
    const committed = outcomes.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [outcome.value] : [],
    );
    const [victim] = outcomes.filter(
      (outcome) => outcome.status === 'rejected',
    );
    assert.equal(committed.length, 1);
    assert.equal(caught.length, 1);
    assert.ok(caught[0] instanceof SqlServerTransactionWriteConflictError);
    assert.equal(victim?.reason, caught[0]);
    const [v] = committed;
    assert.deepEqual(
      await source.query('SELECT id, v FROM dbo.pair ORDER BY id', {}),
      [
        { id: 1, v },
        { id: 2, v },
      ],
    );
  },
);

const left = new Error('the caller left');
const alreadyClosed = (error: unknown): boolean =>
  error instanceof SqlServerTransactionAlreadyClosedError;

void test.each<{
  readonly end: string;
  readonly stored: readonly number[];
  readonly last: (
    transaction: SqlServerQueryable,
    controller: AbortController,
  ) => Promise<unknown>;
  readonly rejection: string;
  readonly expected: (error: unknown) => boolean;
}>(
  [
    {
      end: 'committed',
      stored: [1],
      last: async () => {},
      rejection: 'SqlServerTransactionAlreadyClosedError',
      expected: alreadyClosed,
    },
    {
      end: 'rolled back',
      stored: [],
      last: async () => {
        throw new Error('the work failed');
      },
      rejection: 'SqlServerTransactionAlreadyClosedError',
      expected: alreadyClosed,
    },
    {
      end: 'was rolled back by the server',
      stored: [],
      last: (transaction) => transaction.query(insert, { id: 1 }),
      rejection: 'SqlServerTransactionAlreadyClosedError',
      expected: alreadyClosed,
    },
    {
      end: 'ended by an abort of its signal',
      stored: [],
      last: async (_transaction, controller) => {
        controller.abort(left);
      },
      rejection: 'the reason of the abort',
      expected: (error) => error === left,
    },
  ],
  ({ end, stored, last, rejection, expected }) =>
    test(
      `a statement, a stream and a nested transaction after the transaction ${end} reject with ${rejection}, run no work and store nothing`,
      { skip: emulation },
      async () => {
        // Arrange: with one connection, the read of the stored rows waits
        // for a late statement that was sent.
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        await using source = new MssqlDataSource({
          ...database.config,
          pool: { max: 1 },
        });
        await source.query(
          'CREATE TABLE dbo.messages (id int PRIMARY KEY)',
          {},
        );
        const controller = new AbortController();
        const views: MssqlTransaction[] = [];
        await Promise.allSettled([
          source.transaction(
            async (transaction) => {
              views.push(transaction);
              await transaction.query(insert, { id: 1 });
              await last(transaction, controller);
            },
            { signal: controller.signal },
          ),
        ]);
        const [ended] = views;
        assert.ok(ended);
        let ran = false;

        // Act
        const calls = await Promise.allSettled([
          ended.query(insert, { id: 2 }),
          Array.fromAsync(ended.stream(insert, { id: 3 })),
          ended.transaction(async () => {
            ran = true;
          }),
        ]);

        // Assert
        assert.deepEqual(await storedIds(source), stored);
        assert.equal(ran, false);
        for (const call of calls) {
          assert.equal(call.status, 'rejected');
          assert.ok(expected(call.reason));
        }
      },
    ),
);

test(
  'a sibling of a failed statement in a Promise.all, which goes on after the rollback, stores nothing',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int PRIMARY KEY)', {});
    const rolledBack = new Latch();
    const siblings: Promise<unknown>[] = [];

    // Act
    const outcome = source.transaction(async (transaction) => {
      const sibling = (async () => {
        await rolledBack.wait();
        return transaction.query(insert, { id: 2 });
      })();
      siblings.push(sibling);
      await Promise.all([
        sibling,
        transaction.query('INSERT INTO dbo.missing (id) VALUES (1)', {}),
      ]);
    });
    await assert.rejects(outcome, SqlServerTableDoesNotExistError);
    rolledBack.open();

    // Assert
    const [sibling] = siblings;
    assert.ok(sibling);
    await assert.rejects(sibling, SqlServerTransactionAlreadyClosedError);
    assert.deepEqual(await storedIds(source), []);
  },
);

/** A failure that XACT_ABORT does not act on, so the transaction stays open. */
const refusal = "RAISERROR('a message of the host', 16, 1)";

void test.each<{
  readonly failed: string;
  readonly leave: (transaction: MssqlTransaction) => Promise<void>;
  readonly expected: (error: unknown) => boolean;
}>(
  [
    {
      failed: 'failed and doomed the transaction',
      leave: async (transaction) => {
        void transaction.query(insert, { id: 1 });
      },
      expected: (error) =>
        error instanceof SqlServerUniqueConstraintViolationError,
    },
    {
      failed: 'failed and left the transaction open',
      leave: async (transaction) => {
        void transaction.query(refusal, {});
      },
      expected: (error) =>
        error instanceof SqlServerError && error.number === 50000,
    },
    {
      failed: 'never reached the server, because its own signal had aborted',
      leave: async (transaction) => {
        void transaction.query(
          insert,
          { id: 2 },
          { signal: AbortSignal.abort(left) },
        );
      },
      expected: (error) => error === left,
    },
    {
      failed: 'was refused, because a stream of the transaction was open',
      leave: async (transaction) => {
        for await (const _row of transaction.stream('SELECT 1 AS n', {}))
          void transaction.query(insert, { id: 2 });
      },
      expected: (error) =>
        error instanceof TypeError &&
        error.message.includes('a stream of it is open'),
    },
  ],
  ({ failed, leave, expected }) =>
    test(
      `a transaction whose work left a statement unawaited that ${failed} rejects with its failure, and stores nothing`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        await using source = new MssqlDataSource(database.config);
        await source.query(
          'CREATE TABLE dbo.messages (id int PRIMARY KEY)',
          {},
        );

        // Act
        const outcome = source.transaction(async (transaction) => {
          await transaction.query(insert, { id: 1 });
          await leave(transaction);
        });

        // Assert
        await assert.rejects(outcome, expected);
        assert.deepEqual(await storedIds(source), []);
      },
    ),
);

test(
  'a transaction commits when its work catches a failure that left it open on the server',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int PRIMARY KEY)', {});

    // Act
    await source.transaction(async (transaction) => {
      await transaction.query(insert, { id: 1 });
      await assert.rejects(transaction.query(refusal, {}), { number: 50000 });
    });

    // Assert
    assert.deepEqual(await storedIds(source), [1]);
  },
);

test(
  'a late statement that nobody reads, after the signal of the transaction aborted, is no unhandled rejection',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int PRIMARY KEY)', {});
    const controller = new AbortController();
    const views: MssqlTransaction[] = [];
    const outcome = source.transaction(
      async (transaction) => {
        views.push(transaction);
        await transaction.query(insert, { id: 1 });
        controller.abort(left);
      },
      { signal: controller.signal },
    );
    await assert.rejects(outcome, (error) => error === left);
    const [ended] = views;
    assert.ok(ended);

    // Act: the runner fails a test that has an unhandled rejection.
    void ended.query(insert, { id: 2 });

    // Assert
    assert.deepEqual(await storedIds(source), []);
  },
);

test(
  'a late statement that nobody reads is no unhandled rejection either when the signal aborted after the work resolved, while the transaction waited for a statement left unread',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int PRIMARY KEY)', {});
    const controller = new AbortController();
    const views: MssqlTransaction[] = [];
    const resolving = new Latch();
    const outcome = source.transaction(
      async (transaction) => {
        views.push(transaction);
        void transaction.query("WAITFOR DELAY '00:00:30'", {});
        resolving.open();
      },
      { signal: controller.signal },
    );
    await resolving.wait();
    await setImmediate();
    const [ended] = views;
    assert.ok(ended);
    // The work is over before the abort: the transaction refuses a call.
    await assert.rejects(
      ended.transaction(async () => {}),
      SqlServerTransactionAlreadyClosedError,
    );
    controller.abort(left);
    await assert.rejects(outcome, (error) => error === left);

    // Act: the runner fails a test that has an unhandled rejection.
    void ended.query(insert, { id: 2 });

    // Assert
    assert.deepEqual(await storedIds(source), []);
  },
);

const ownFailure = new Error('the work failed');
const countMismatch = (error: unknown): boolean =>
  error instanceof SqlServerError && error.number === 266;
const closedWith =
  (number: number | undefined) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof SqlServerTransactionAlreadyClosedError);
    const { cause } = error;
    assert.equal(
      Error.isError(cause) && 'number' in cause ? cause.number : undefined,
      number,
    );
    return true;
  };

// Each query runs in sp_executesql, which fails with 266 when the statement
// changed the count of open transactions.
void test.each<{
  readonly sql: string;
  readonly then: string;
  readonly work: (statement: Promise<unknown>) => Promise<void>;
  readonly rejection: string;
  readonly expected: (error: unknown) => boolean;
  readonly stored: readonly number[];
}>(
  [
    ...[
      { sql: 'COMMIT TRANSACTION', stored: [1] },
      { sql: 'ROLLBACK TRANSACTION', stored: [] },
    ].flatMap((row) => [
      {
        ...row,
        then: 'awaits it',
        work: async (statement: Promise<unknown>) => {
          await statement;
        },
        rejection: "the server's error 266",
        expected: countMismatch,
      },
      {
        ...row,
        then: 'throws its own error after it',
        work: async (statement: Promise<unknown>) => {
          await assert.rejects(statement, countMismatch);
          throw ownFailure;
        },
        rejection: 'the error of the work',
        expected: (error: unknown) => error === ownFailure,
      },
    ]),
    {
      sql: 'COMMIT TRANSACTION',
      then: 'catches its failure',
      work: (statement) => assert.rejects(statement, countMismatch),
      rejection: 'SqlServerTransactionAlreadyClosedError of 3902',
      expected: closedWith(3902),
      stored: [1],
    },
    {
      sql: 'ROLLBACK TRANSACTION',
      then: 'catches its failure',
      work: (statement) => assert.rejects(statement, countMismatch),
      rejection: "the server's error 266",
      expected: countMismatch,
      stored: [],
    },
    {
      sql: 'ROLLBACK TRANSACTION; BEGIN TRANSACTION',
      then: 'awaits it',
      work: async (statement) => {
        await statement;
      },
      rejection: 'SqlServerTransactionAlreadyClosedError',
      expected: closedWith(undefined),
      stored: [],
    },
  ],
  ({ sql, then, work, rejection, expected, stored }) =>
    test(
      `a transaction whose work sends its own ${sql} and ${then} rejects with ${rejection}`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        await using source = new MssqlDataSource(database.config);
        await source.query(
          'CREATE TABLE dbo.messages (id int PRIMARY KEY)',
          {},
        );

        // Act
        const outcome = source.transaction(async (transaction) => {
          await transaction.query(insert, { id: 1 });
          await work(transaction.query(sql, {}));
        });

        // Assert
        await assert.rejects(outcome, expected);
        assert.deepEqual(await storedIds(source), stored);
      },
    ),
);

void test.each<{
  readonly call: string;
  readonly start: (transaction: MssqlTransaction) => Promise<unknown>;
}>(
  [
    {
      call: 'query',
      start: (transaction) => transaction.query(insert, { id: 2 }),
    },
    {
      call: 'stream',
      start: (transaction) =>
        Array.fromAsync(transaction.stream(insert, { id: 2 })),
    },
  ],
  ({ call, start }) =>
    test(
      `a ${call} that the work makes after its own ROLLBACK TRANSACTION; BEGIN TRANSACTION rejects with SqlServerTransactionAlreadyClosedError, and stores nothing`,
      { skip: emulation },
      async () => {
        // Arrange: with one connection, the read of the stored rows runs on
        // the session of the transaction.
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        await using source = new MssqlDataSource({
          ...database.config,
          pool: { max: 1 },
        });
        await source.query(
          'CREATE TABLE dbo.messages (id int PRIMARY KEY)',
          {},
        );
        let calls: PromiseSettledResult<unknown>[] = [];

        // Act
        const outcome = source.transaction(async (transaction) => {
          await transaction.query(insert, { id: 1 });
          await transaction.query(
            'ROLLBACK TRANSACTION; BEGIN TRANSACTION',
            {},
          );
          calls = await Promise.allSettled([start(transaction)]);
        });

        // Assert
        await assert.rejects(outcome, alreadyClosed);
        assert.deepEqual(await storedIds(source), []);
        const [made] = calls;
        assert.equal(made?.status, 'rejected');
        assert.ok(alreadyClosed(made.reason));
      },
    ),
);

test(
  'the calls of one transaction run one at a time, in call order',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query(
      'CREATE TABLE dbo.messages (seq int IDENTITY PRIMARY KEY, id int)',
      {},
    );
    const insert = 'INSERT INTO dbo.messages (id) VALUES (@id)';

    // Act
    await source.transaction(async (transaction) => {
      await Promise.all(
        [1, 2, 3].map((id) => transaction.query(insert, { id })),
      );
    });

    // Assert
    assert.deepEqual(
      await source.query('SELECT id FROM dbo.messages ORDER BY seq', {}),
      [{ id: 1 }, { id: 2 }, { id: 3 }],
    );
  },
);

test(
  'a transaction gives the value of its work once it commits, and a nested transaction gives the value of its own work',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int)', {});

    // Act
    const value = await source.transaction(async (outer) => {
      await outer.query('INSERT INTO dbo.messages (id) VALUES (1)', {});
      const nested = await outer.transaction(async (inner) =>
        inner.query('SELECT @@TRANCOUNT AS depth', {}),
      );
      return { nested };
    });

    // Assert
    assert.deepEqual(value, { nested: [{ depth: 1 }] });
    assert.deepEqual(await source.query('SELECT id FROM dbo.messages', {}), [
      { id: 1 },
    ]);
  },
);

test(
  'a nested transaction joins the outer one, and rolls back with it',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);
    await source.query('CREATE TABLE dbo.messages (id int)', {});
    const insert = 'INSERT INTO dbo.messages (id) VALUES (@id)';
    const failure = new Error('the outer work failed');
    const inner: unknown[] = [];

    // Act
    const outcome = source.transaction(async (outer) => {
      await outer.query(insert, { id: 1 });
      await outer.transaction(async (nested) => {
        await nested.query(insert, { id: 2 });
        inner.push(...(await nested.query('SELECT @@TRANCOUNT AS depth', {})));
      });
      throw failure;
    });

    // Assert
    await assert.rejects(outcome, (error) => error === failure);
    assert.deepEqual(inner, [{ depth: 1 }]);
    assert.deepEqual(await source.query('SELECT id FROM dbo.messages', {}), []);
  },
);

test(
  'a nested transaction that asks for an isolation level rejects with a TypeError',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource(database.config);

    // Act
    const outcome = source.transaction(async (outer) => {
      await outer.transaction(async () => {}, {
        isolationLevel: 'serializable',
      });
    });

    // Assert
    await assert.rejects(outcome, TypeError);
  },
);

void test.each(
  [
    {
      refusal: 'a wrong password',
      options: { password: 'not-the-password' },
      Kind: SqlServerAuthenticationFailedError,
      number: 18456,
    },
    {
      refusal: 'a database that does not exist',
      options: { database: 'no_such_database' },
      Kind: SqlServerDatabaseDoesNotExistError,
      number: 4060,
    },
  ],
  ({ refusal, options, Kind, number }) =>
    test(
      `a login that the server refuses for ${refusal} rejects with ${Kind.name} ${number}`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        await using source = new MssqlDataSource({
          ...database.config,
          ...options,
        });

        // Act
        const outcome = source.query('SELECT 1 AS one', {});

        // Assert
        await assert.rejects(
          outcome,
          (error) => error instanceof Kind && error.number === number,
        );
      },
    ),
);

void test.each(
  [
    {
      refusal: 'is disabled',
      change: () => 'DISABLE',
      number: 18470,
    },
    {
      refusal: 'must change its password',
      change: (password: string) =>
        `WITH PASSWORD = N'${password}' MUST_CHANGE, CHECK_POLICY = ON, CHECK_EXPIRATION = ON`,
      number: 18488,
    },
  ],
  ({ refusal, change, number }) =>
    test(
      `a login that the server refuses because it ${refusal} rejects with SqlServerAuthenticationFailedError ${number}`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        await using login = await database.login();
        await using admin = new MssqlDataSource(database.config);
        await admin.query(
          `ALTER LOGIN ${quoteIdentifier(login.user)} ${change(login.password)}`,
          {},
        );
        await using source = new MssqlDataSource(login.config);

        // Act
        const outcome = source.query('SELECT 1 AS one', {});

        // Assert
        await assert.rejects(
          outcome,
          (error) =>
            error instanceof SqlServerAuthenticationFailedError &&
            error.number === number,
        );
      },
    ),
);

test(
  'a connect that reaches no server rejects with SqlServerDatabaseNotReachableError',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource({
      ...database.config,
      port: 1,
    });

    // Act
    const outcome = source.query('SELECT 1 AS one', {});

    // Assert
    await assert.rejects(outcome, SqlServerDatabaseNotReachableError);
  },
);

void test.each(calls, ({ call, start }) =>
  test(
    `a login that the server disables after the first connection rejects ${call} that needs a new connection with SqlServerAuthenticationFailedError 18470`,
    { skip: emulation },
    async (t) => {
      // Arrange: the transaction holds the one connection that the data
      // source made before the login was disabled.
      await using database = await new SqlServer({
        environment: process.env,
      }).database();
      await using login = await database.login();
      await using admin = new MssqlDataSource(database.config);
      await using source = new MssqlDataSource(login.config);
      await source.query('SELECT 1 AS one', {});
      await admin.query(
        `ALTER LOGIN ${quoteIdentifier(login.user)} DISABLE`,
        {},
      );

      // Act
      const outcome = source.transaction(async () => {
        await start(source, t.signal);
      });

      // Assert
      await assert.rejects(
        outcome,
        (error) =>
          error instanceof SqlServerAuthenticationFailedError &&
          error.number === 18470,
      );
    },
  ),
);

test(
  'a connection that the server kills under a running query never goes back to the data source: the 20 queries that wait for it succeed, after each of 5 KILLs',
  { skip: emulation },
  async () => {
    // Arrange: with one connection, the queries wait for the killed one, and
    // the pool checks it the moment the killed query lets it go.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource({
      ...database.config,
      pool: { max: 1 },
    });
    await using killer = new MssqlDataSource(database.config);
    const failures: unknown[] = [];

    // Act
    for (let round = 0; round < 5; round += 1) {
      const [row] = await source.query('SELECT @@SPID AS spid', {});
      const spid = Number(row?.['spid']);
      const running = source.query("WAITFOR DELAY '00:00:30'", {});
      // It rejects while the loop below still polls; the assert takes that
      // rejection.
      running.catch(() => {});
      for (;;) {
        const waiting = await killer.query(
          "SELECT 1 AS waiting FROM sys.dm_exec_requests WHERE session_id = @spid AND wait_type = 'WAITFOR'",
          { spid },
        );
        if (waiting.length > 0) break;
      }
      const next = Promise.allSettled(
        Array.from({ length: 20 }, () => source.query('SELECT 1 AS one', {})),
      );
      await killer.query(`KILL ${spid}`, {});
      await assert.rejects(running, SqlServerConnectionClosedError);
      for (const outcome of await next)
        if (outcome.status === 'rejected') failures.push(outcome.reason);
    }

    // Assert
    assert.deepEqual(failures, []);
  },
);

test(
  'a data source takes an ADO.NET connection string, and the settings that it forces win over the string',
  { skip: emulation },
  async () => {
    // Arrange: the string asks for a request time limit of 1 s, which mssql
    // reads in milliseconds.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using source = new MssqlDataSource({
      connectionString: `Server=${database.host},${database.port};Database=${database.database};User Id=${database.user};Password=${database.password};Encrypt=false;TrustServerCertificate=true;Request Timeout=1000`,
    });

    // Act
    const rows = await source.query(
      "WAITFOR DELAY '00:00:02'; SELECT DB_NAME() AS name, @@OPTIONS & 16384 AS xactAbort",
      {},
    );

    // Assert
    assert.deepEqual(rows, [{ name: database.database, xactAbort: 16384 }]);
  },
);

test(
  'a data source of a connection string ends an idle connection after the idleTimeoutMillis of its pool',
  { skip: emulation },
  async (t) => {
    // Arrange: mssql's parser reads no idle time from a string, and its pool
    // ends a connection that waited 30 s when no other time reaches it. So a
    // connection that may wait 20 s, idle since before, tells the two apart.
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    const { config, connectionString } = database;
    await using longer = new MssqlDataSource({
      ...config,
      pool: { idleTimeoutMillis: 20_000 },
    });
    await using source = new MssqlDataSource({
      connectionString,
      pool: { idleTimeoutMillis: 1 },
    });
    await using observer = new MssqlDataSource(config);
    // A new session can take the session_id of one that ended; the
    // connection_id of a connection is its own.
    const connection =
      'SELECT connection_id AS id FROM sys.dm_exec_connections';
    const [kept] = await longer.query(
      `${connection} WHERE session_id = @@SPID`,
      {},
    );

    // Act
    const [idle] = await source.query(
      `${connection} WHERE session_id = @@SPID`,
      {},
    );
    assert.ok(kept);
    assert.ok(idle);
    const open = await waitFor(
      async () => {
        const rows = await observer.query(
          `${connection} WHERE connection_id IN (@kept, @idle)`,
          { kept: String(kept['id']), idle: String(idle['id']) },
        );
        assert.ok(!rows.some(({ id }) => id === idle['id']));
        return rows;
      },
      { signal: t.signal },
    );

    // Assert: an order, not a duration.
    assert.deepEqual(open, [kept]);
  },
);

test('the options take none of the settings that the data source forces', async () => {
  // Arrange: the constructor does not log in, so no server is needed.
  const base = { server: 'localhost' };

  // Act
  const sources = [
    new MssqlDataSource({
      ...base,
      // @ts-expect-error the data source runs each request with no time limit
      requestTimeout: 15_000,
    }),
    new MssqlDataSource({
      ...base,
      // @ts-expect-error the data source checks a borrow by its socket
      validateConnection: true,
    }),
    new MssqlDataSource({
      ...base,
      // @ts-expect-error mssql reads options.requestTimeout before the top-level key
      options: { requestTimeout: 15_000 },
    }),
    new MssqlDataSource({
      ...base,
      // @ts-expect-error every session runs with XACT_ABORT ON
      options: { abortTransactionOnError: false },
    }),
    new MssqlDataSource({
      ...base,
      // @ts-expect-error the caller's signal ends a wait for a connection
      pool: { acquireTimeoutMillis: 30_000 },
    }),
    new MssqlDataSource({
      connectionString: 'Server=localhost',
      // @ts-expect-error the caller's signal ends a wait for a connection
      pool: { acquireTimeoutMillis: 30_000 },
    }),
  ];

  // Assert
  for (const source of sources) await source[Symbol.asyncDispose]();
});

/** A tedious connection of a host's own adapter, with no package between. */
async function tediousConnection(
  database: SqlServerDatabase,
): Promise<Connection & AsyncDisposable> {
  const connection = new Connection({
    server: database.host,
    authentication: {
      type: 'default',
      options: { userName: database.user, password: database.password },
    },
    options: {
      port: database.port,
      database: database.database,
      encrypt: false,
      trustServerCertificate: true,
    },
  });
  await new Promise<void>((resolve, reject) =>
    connection.connect((error) => (error ? reject(error) : resolve())),
  );
  return Object.assign(connection, {
    [Symbol.asyncDispose]: async () => {
      if (connection.closed) return;
      const ended = once(connection, 'end');
      connection.close();
      await ended;
    },
  });
}

test('the TLS socket of a connection is destroyed when the connection ends, which tedious leaves open and Bun then never frees', async (t) => {
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  const connection = new Connection({
    server: database.host,
    authentication: {
      type: 'default',
      options: { userName: database.user, password: database.password },
    },
    options: {
      port: database.port,
      database: database.database,
      encrypt: true,
      trustServerCertificate: true,
    },
  });
  endTlsWithConnection(connection);
  const secure = once(connection, 'secure', { signal: t.signal });
  const connected = once(connection, 'connect', { signal: t.signal });
  const ended = once(connection, 'end', { signal: t.signal });

  connection.connect();
  const opened: unknown[] = await secure;
  const [tls] = opened;
  assert.ok(tls instanceof TLSSocket);
  await connected;
  const open = !tls.destroyed;
  connection.close();
  await ended;

  assert.equal(open, true);
  assert.equal(tls.destroyed, true);
});

/** The error that tedious rejects one statement with. */
const tediousRejection = (connection: Connection, sql: string) =>
  new Promise<unknown>((resolve, reject) =>
    connection.execSql(
      new Request(sql, (error) =>
        error
          ? resolve(error)
          : reject(new Error(`the statement resolved: ${sql}`)),
      ),
    ),
  );

const duplicateCodes =
  'CREATE TABLE dbo.codes (code int); INSERT INTO dbo.codes VALUES (1), (1)';
// SQL Server sends 1505, the duplicate key, then 1750, "Could not create
// constraint or index".
const uniqueCode =
  'ALTER TABLE dbo.codes ADD CONSTRAINT unique_code UNIQUE (code)';

void test.each(
  [
    {
      driver: "tedious's RequestError of one server error",
      Kind: SqlServerTableDoesNotExistError,
      number: 208,
      thrown: async (database: SqlServerDatabase) => {
        await using connection = await tediousConnection(database);
        const thrown = await tediousRejection(
          connection,
          'SELECT * FROM dbo.missing',
        );
        assert.ok(thrown instanceof RequestError);
        return thrown;
      },
    },
    {
      driver: "tedious's AggregateError of two server errors",
      Kind: SqlServerUniqueConstraintViolationError,
      number: 1505,
      thrown: async (database: SqlServerDatabase) => {
        await using source = new MssqlDataSource(database.config);
        await source.query(duplicateCodes, {});
        await using connection = await tediousConnection(database);
        const thrown = await tediousRejection(connection, uniqueCode);
        assert.ok(thrown instanceof AggregateError);
        return thrown;
      },
    },
    {
      driver: "mssql's RequestError of two server errors",
      Kind: SqlServerUniqueConstraintViolationError,
      number: 1505,
      thrown: async (database: SqlServerDatabase) => {
        await using source = new MssqlDataSource(database.config);
        await source.query(duplicateCodes, {});
        const pool = new mssql.ConnectionPool({
          server: database.host,
          port: database.port,
          user: database.user,
          password: database.password,
          database: database.database,
          options: { encrypt: false, trustServerCertificate: true },
        });
        try {
          await pool.connect();
          const thrown = await pool
            .request()
            .query(uniqueCode)
            .then(
              () => assert.fail('the statement resolved'),
              (error: unknown) => error,
            );
          assert.ok(thrown instanceof mssql.RequestError);
          return thrown;
        } finally {
          await pool.close();
        }
      },
    },
  ],
  ({ driver, Kind, number, thrown }) =>
    test(
      `mapDriverError gives ${Kind.name} with the number of the first server error of ${driver}, with that error as its cause`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
        }).database();
        const error = await thrown(database);

        // Act
        const mapped = mapDriverError(error);

        // Assert
        assert.ok(mapped instanceof Kind);
        assert.equal(mapped.number, number);
        assert.equal(mapped.cause, error);
      },
    ),
);

test(
  'mapDriverError gives SqlServerConnectionClosedError of a statement that tedious refuses on a closed connection',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
    }).database();
    await using connection = await tediousConnection(database);
    const ended = once(connection, 'end');
    connection.close();
    await ended;
    const error = await tediousRejection(connection, 'SELECT 1 AS one');

    // Act
    const mapped = mapDriverError(error);

    // Assert
    assert.ok(mapped instanceof SqlServerConnectionClosedError);
    assert.equal(mapped.cause, error);
  },
);

test('mapDriverError gives back a value that no driver threw', () => {
  // Arrange
  const reason = new Error('the caller left');

  // Act
  const mapped = mapDriverError(reason);

  // Assert
  assert.equal(mapped, reason);
});
