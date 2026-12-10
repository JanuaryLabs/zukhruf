import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { test } from '@zukhruf/parameterized-test';
import { SqlServer, type SqlServerDatabase } from '@zukhruf/testing/sqlserver';

import {
  SqlServerAuthenticationFailedError,
  SqlServerColumnNotFoundError,
  SqlServerConnectionClosedError,
  SqlServerDataSource,
  type SqlServerDataSourceOptions,
  SqlServerDatabaseAlreadyExistsError,
  SqlServerDatabaseDoesNotExistError,
  SqlServerDatabaseNotReachableError,
  SqlServerError,
  SqlServerForeignKeyConstraintViolationError,
  SqlServerInconsistentColumnDataError,
  SqlServerLengthMismatchError,
  SqlServerNullConstraintViolationError,
  SqlServerPermissionDeniedError,
  SqlServerTableDoesNotExistError,
  SqlServerTransactionAlreadyClosedError,
  SqlServerUniqueConstraintViolationError,
  SqlServerValueOutOfRangeError,
} from './index.ts';

const image = 'mcr.microsoft.com/mssql/server:2025-latest';

// SQL Server 2025 crashes at start about once in 41 starts when an arm64
// engine emulates amd64 (#5469), so a test that runs it runs only where the
// engine runs amd64 natively, as on CI.
const emulation = await SqlServer.emulation({ environment: process.env });

const dataSource = (
  database: SqlServerDatabase,
  options: Pick<
    SqlServerDataSourceOptions,
    'pool' | 'password' | 'database' | 'port'
  > = {},
) =>
  new SqlServerDataSource({
    server: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    options: { encrypt: false, trustServerCertificate: true },
    ...options,
  });

test(
  'a SET option and a #temp table of one query are gone at the next query on the same session',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database, { pool: { max: 1 } });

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
      spid: first?.['spid'],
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
      image,
    }).database();
    await using source = dataSource(database);
    await using killer = dataSource(database);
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
      image,
    }).database();
    await using source = dataSource(database);
    await using killer = dataSource(database);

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

test(
  'an abort while a query waits for a connection rejects at once with the reason',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database, { pool: { max: 1 } });
    const held = Promise.withResolvers<void>();
    const holding = source.transaction(() => held.promise);
    const controller = new AbortController();
    const reason = new Error('the caller left');

    try {
      // Act
      const waiting = source.query(
        'SELECT 1 AS one',
        {},
        {
          signal: controller.signal,
        },
      );
      controller.abort(reason);

      // Assert: the only connection is still held by the transaction.
      await assert.rejects(waiting, (error) => error === reason);
    } finally {
      held.resolve();
      await holding;
    }
  },
);

test(
  'an abort of a running query stops it on the server',
  { skip: emulation },
  async (t) => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database, { pool: { max: 1 } });
    await using observer = dataSource(database);
    const marker = `marker_${randomBytes(4).toHex()}`;
    const controller = new AbortController();
    const reason = new Error('the caller left');

    // Act
    const running = source.query(
      `WAITFOR DELAY '00:01:00' /* ${marker} */`,
      {},
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(reason), 200);
    await assert.rejects(running, (error) => error === reason);
    // The one connection comes back only when the server ended the WAITFOR,
    // well before its minute.
    await source.query(
      'SELECT 1 AS one',
      {},
      {
        signal: t.signal,
      },
    );

    // Assert
    assert.deepEqual(
      await observer.query(
        `SELECT COUNT(*) AS running FROM sys.dm_exec_requests AS request
         CROSS APPLY sys.dm_exec_sql_text(request.sql_handle) AS statement
         WHERE request.session_id <> @@SPID AND statement.text LIKE @marker`,
        { marker: `%WAITFOR%${marker}%` },
      ),
      [{ running: 0 }],
    );
  },
);

void test.each(
  [
    {
      Kind: SqlServerUniqueConstraintViolationError,
      number: 2627,
      sql: 'CREATE TABLE #t (id int PRIMARY KEY); INSERT INTO #t VALUES (1), (1)',
    },
    {
      Kind: SqlServerForeignKeyConstraintViolationError,
      number: 547,
      sql: 'CREATE TABLE #t (v int CHECK (v > 0)); INSERT INTO #t VALUES (0)',
    },
    {
      Kind: SqlServerNullConstraintViolationError,
      number: 515,
      sql: 'CREATE TABLE #t (v int NOT NULL); INSERT INTO #t VALUES (NULL)',
    },
    {
      Kind: SqlServerTableDoesNotExistError,
      number: 208,
      sql: 'SELECT * FROM dbo.missing_table',
    },
    {
      Kind: SqlServerColumnNotFoundError,
      number: 207,
      sql: 'SELECT missing_column FROM sys.objects',
    },
    {
      Kind: SqlServerTransactionAlreadyClosedError,
      number: 3902,
      sql: 'COMMIT TRANSACTION',
    },
    {
      Kind: SqlServerAuthenticationFailedError,
      number: 18456,
      sql: "RAISERROR(18456, 14, 1, 6, N'nobody', 0, N'', 0, N'')",
    },
    {
      Kind: SqlServerDatabaseAlreadyExistsError,
      number: 1801,
      sql: "DECLARE @name sysname = DB_NAME(); EXEC (N'CREATE DATABASE ' + @name)",
    },
    {
      Kind: SqlServerLengthMismatchError,
      number: 2628,
      sql: "CREATE TABLE #t (v varchar(2)); INSERT INTO #t VALUES ('abc')",
    },
    {
      Kind: SqlServerInconsistentColumnDataError,
      number: 8169,
      sql: "SELECT CAST('x' AS uniqueidentifier) AS id",
    },
    {
      Kind: SqlServerValueOutOfRangeError,
      number: 220,
      sql: 'SELECT CAST(300 AS tinyint) AS small',
    },
    {
      Kind: SqlServerPermissionDeniedError,
      number: 262,
      sql: "CREATE USER reader WITHOUT LOGIN; EXECUTE AS USER = 'reader'; CREATE TABLE dbo.refused (id int)",
    },
    {
      Kind: SqlServerError,
      number: 50000,
      sql: "RAISERROR('a message of the host', 16, 1)",
    },
  ],
  ({ Kind, number, sql }) =>
    test(
      `server error ${number} rejects with ${Kind.name}`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
          image,
        }).database();
        await using source = dataSource(database);

        // Act
        const outcome = source.query(sql, {});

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

test(
  'a Date with milliseconds that DateTime would round comes back as it went',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database);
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
  'a duplicate key rolls the whole transaction back and rejects with the error of the statement',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database);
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
  'work that catches the error that doomed its transaction still gets that error from transaction()',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database);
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

test(
  'the calls of one transaction run one at a time, in call order',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database);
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
  'a nested transaction joins the outer one, and rolls back with it',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database);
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
      image,
    }).database();
    await using source = dataSource(database);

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
      `a login that the server refuses for ${refusal} rejects with ${Kind.name} ${number} and does not end the process`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await new SqlServer({
          environment: process.env,
          image,
        }).database();
        await using source = dataSource(database, options);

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

test(
  'a connect that reaches no server rejects with SqlServerDatabaseNotReachableError',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await new SqlServer({
      environment: process.env,
      image,
    }).database();
    await using source = dataSource(database, { port: 1 });

    // Act
    const outcome = source.query('SELECT 1 AS one', {});

    // Assert
    await assert.rejects(outcome, SqlServerDatabaseNotReachableError);
  },
);

test('the options take none of the settings that the data source forces', async () => {
  // Arrange: the constructor does not log in, so no server is needed.
  const base = { server: 'localhost' };

  // Act
  const sources = [
    new SqlServerDataSource({
      ...base,
      // @ts-expect-error the data source runs each request with no time limit
      requestTimeout: 15_000,
    }),
    new SqlServerDataSource({
      ...base,
      // @ts-expect-error the data source checks a borrow by its socket
      validateConnection: true,
    }),
    new SqlServerDataSource({
      ...base,
      // @ts-expect-error mssql reads options.requestTimeout before the top-level key
      options: { requestTimeout: 15_000 },
    }),
    new SqlServerDataSource({
      ...base,
      // @ts-expect-error every session runs with XACT_ABORT ON
      options: { abortTransactionOnError: false },
    }),
    new SqlServerDataSource({
      ...base,
      // @ts-expect-error the caller's signal ends a wait for a connection
      pool: { acquireTimeoutMillis: 30_000 },
    }),
  ];

  // Assert
  for (const source of sources) await source[Symbol.asyncDispose]();
});
