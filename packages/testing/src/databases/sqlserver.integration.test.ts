import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import sql from 'mssql';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import { waitFor } from '../async/wait-for.ts';
import { DockerTestbed, forLogMessage } from '../docker/index.ts';
import { childEnvironment } from '../testing/child-process.ts';
import { VERIFICATION, removeScope } from '../testing/verification-scope.ts';
import { SqlServer, type SqlServerDatabase } from './sqlserver.ts';

const sqlServer = new SqlServer({ environment: process.env });
const docker = new DockerTestbed({ environment: process.env });

/** A connected pool of `config`, which `await using` closes. */
async function connect(
  config: sql.config,
): Promise<sql.ConnectionPool & AsyncDisposable> {
  const pool = await new sql.ConnectionPool(config).connect();
  return Object.assign(pool, {
    [Symbol.asyncDispose]: () => pool.close(),
  });
}

/** A connected pool of master on the server of `database`. */
const master = (database: SqlServerDatabase) =>
  connect({ ...database.config, database: 'master' });

/** Whether the server of `observer` has a database named `name`. */
async function exists(
  observer: SqlServerDatabase,
  name: string,
): Promise<boolean> {
  await using pool = await master(observer);
  const { recordset } = await pool
    .request()
    .input('name', name)
    .query<{ id: number | null }>('SELECT DB_ID(@name) AS id');
  return recordset[0]?.id !== null;
}

/** The databases of the stock on the server of `observer` (ADR 0052). */
const STOCK = "name LIKE N'zukhruf\\_stock\\_%' ESCAPE '\\'";

/** The number of databases in the stock of the server of `observer`. */
async function stocked(observer: SqlServerDatabase): Promise<number> {
  await using pool = await master(observer);
  const { recordset } = await pool
    .request()
    .query<{ count: number }>(
      `SELECT COUNT(*) AS count FROM sys.databases WHERE ${STOCK}`,
    );
  return recordset[0]?.count ?? 0;
}

/** Drops every database of the stock of the server of `observer`. */
async function emptyStock(observer: SqlServerDatabase): Promise<void> {
  await using pool = await master(observer);
  await pool.request().batch(`DECLARE @name sysname, @drop nvarchar(300);
WHILE 1 = 1
BEGIN
  SET @name = NULL;
  SELECT TOP (1) @name = name FROM sys.databases WHERE ${STOCK};
  IF @name IS NULL BREAK;
  SET @drop = N'DROP DATABASE ' + QUOTENAME(@name);
  EXEC (@drop);
END`);
}

/** The data directory of a shared server on this engine, in MiB: an eighth of its memory, at least 2 GiB. */
async function diskMib(): Promise<number> {
  const { MemTotal = 0 } = await (await docker.client()).info();
  return Math.max(2048, Math.floor(MemTotal / 8 / 2 ** 20));
}

/** A session in model, which holds model until the pool closes: a CREATE DATABASE then waits for it. */
async function holdModel(
  database: SqlServerDatabase,
): Promise<sql.ConnectionPool & AsyncDisposable> {
  const pool = await connect({
    ...database.config,
    database: 'model',
    // The pool would close its idle session after 30 s, and so free model before the hold ends.
    pool: { min: 1 },
  });
  // A connected pool keeps its session only once a request has run on it.
  await pool.request().query('SELECT 1');
  return pool;
}

test("a shared server keeps the default workers of the engine's CPUs, with 1024 MB and 4 MiB for each worker as its memory limit, an eighth of the engine's memory as its disk, at least 2 GiB, and no memory limit on its container", async () => {
  // Arrange: Microsoft's default for 64 bits, which a limit of 2048 MB or less halves.
  const { NCPU = 0 } = await (await docker.client()).info();
  const workers = NCPU <= 4 ? 512 : 512 + (NCPU - 4) * (NCPU <= 64 ? 16 : 32);
  const limitMb = 1024 + workers * 4;
  const disk = await diskMib();

  // Act
  await using database = await sqlServer.database();

  // Assert
  await using pool = await connect(database.config);
  const { recordset } = await pool
    .request()
    .query<{ workers: number; memory: number }>(
      'SELECT max_workers_count AS workers, CAST(physical_memory_kb / 1024 AS int) AS memory FROM sys.dm_os_sys_info',
    );
  const container = await (
    await docker.client()
  ).containers.find(database.containerId);
  assert.ok(container, 'The shared server must have a container');
  const { stdout } = await container.exec({
    Cmd: ['df', '-kP', '/var/opt/mssql'],
  });
  assert.deepEqual(
    {
      ...recordset[0],
      diskKib: Number(stdout.trim().split('\n').at(-1)?.split(/\s+/)[1]),
      container: (await container.inspect()).HostConfig?.Memory,
    },
    {
      workers,
      memory: limitMb,
      diskKib: disk * 1024,
      container: 0,
    },
  );
});

test('a SQL Server database stays open with no connection: its create turns off AUTO_CLOSE, which Express turns on for each new database', async () => {
  // Act
  await using database = await sqlServer.database();

  // Assert
  await using pool = await connect(database.config);
  const { recordset } = await pool
    .request()
    .query<{ autoClose: boolean }>(
      'SELECT is_auto_close_on AS autoClose FROM sys.databases WHERE name = DB_NAME()',
    );
  assert.deepEqual(recordset, [{ autoClose: false }]);
});

test('a SQL Server database has READ_COMMITTED_SNAPSHOT and ALLOW_SNAPSHOT_ISOLATION on, as Azure SQL Database has', async () => {
  // Act
  await using database = await sqlServer.database();

  // Assert
  await using pool = await connect(database.config);
  const { recordset } = await pool.request().query<{
    readCommittedSnapshot: boolean;
    snapshotIsolation: number;
  }>('SELECT is_read_committed_snapshot_on AS readCommittedSnapshot, snapshot_isolation_state AS snapshotIsolation FROM sys.databases WHERE name = DB_NAME()');
  assert.deepEqual(recordset, [
    { readCommittedSnapshot: true, snapshotIsolation: 1 },
  ]);
});

test('the disposal of a SQL Server database ends the sessions in it and drops it: no database and no session of it stays', async () => {
  // Arrange: a session in the database that the test leaves open.
  await using observer = await sqlServer.database();
  const database = await sqlServer.database();
  const left = new sql.ConnectionPool({ ...database.config, pool: { min: 1 } });
  // The drop ends the session, and mssql emits that as an error of the pool.
  left.on('error', () => {});
  await left.connect();
  try {
    const { recordset } = await left.request().query<{
      session: number;
      login: Date;
    }>('SELECT session_id AS session, login_time AS login FROM sys.dm_exec_sessions WHERE session_id = @@SPID');
    const [session] = recordset;
    assert.ok(session);

    // Act
    await database.cleanup();

    // Assert
    await using pool = await master(observer);
    const { recordset: after } = await pool
      .request()
      .input('session', session.session)
      .input('login', session.login)
      .input('name', database.database)
      .query<{
        database: number | null;
        sessions: number;
      }>(
        'SELECT DB_ID(@name) AS [database], (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE session_id = @session AND login_time = @login) AS sessions',
      );
    assert.deepEqual(after, [{ database: null, sessions: 0 }]);
  } finally {
    await left.close();
  }
});

test('the disposal of a SQL Server database whose shared server the engine removed resolves, and removes the undo step of the database', async (t) => {
  // Arrange: a shared server of this test's own scope; the engine removes a shared server when it stops.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  try {
    const database = await scoped.database({ signal: t.signal });
    const client = await docker.client();
    const container = await client.containers.find(database.containerId);
    assert.ok(container, 'The shared server must have a container');
    const removed = container.wait({ condition: 'removed', signal: t.signal });
    await container.kill();
    await removed;

    // Act
    await database.cleanup();

    // Assert
    assert.deepEqual(
      (await client.volumes.list()).filter(({ Labels }) =>
        JSON.stringify(Labels).includes(database.database),
      ),
      [],
    );
  } finally {
    await removeScope(scope);
  }
});

test('while a session holds model, a burst of databases on one shared server takes each from the stock: no CREATE DATABASE waits on model', async (t) => {
  // Arrange: a shared server of this test's own scope whose stock holds the burst, and a session in model. A CREATE DATABASE would wait for model, and fail with 1807 after about 20.6 s.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  const size = 5;
  try {
    await using observer = await scoped.database({ signal: t.signal });
    await waitFor(async () => assert.ok((await stocked(observer)) >= size), {
      signal: t.signal,
      interval: 100,
    });
    let burst: PromiseSettledResult<SqlServerDatabase>[] = [];
    try {
      await using _model = await holdModel(observer);

      // Act
      burst = await Promise.allSettled(
        Array.from({ length: size }, () =>
          scoped.database({ signal: t.signal }),
        ),
      );

      // Assert
      assert.deepEqual(
        burst.flatMap((result) =>
          result.status === 'rejected' ? [String(result.reason)] : [],
        ),
        [],
      );
    } finally {
      await Promise.all(
        burst.flatMap((result) =>
          result.status === 'fulfilled' ? [result.value.cleanup()] : [],
        ),
      );
    }
  } finally {
    await removeScope(scope);
  }
});

/** Runs `file` with `node --test`, and gives its end and output. */
const runFile = (file: string) =>
  new Command(process.execPath, ['--test', file], {
    env: childEnvironment(),
    clock: globalThis,
  }).run();

test('two processes that take databases from one stock at once get different databases', async (t) => {
  // Arrange: a shared server of this test's own scope whose stock holds every database of both processes, and two test files that each take five at once.
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-testing-sqlserver-stock-',
  );
  const scope = randomUUID();
  const labels = { [VERIFICATION]: scope };
  const scoped = new SqlServer({ environment: process.env, labels });
  const each = 5;
  try {
    await using observer = await scoped.database({ signal: t.signal });
    await waitFor(
      async () => assert.ok((await stocked(observer)) >= 2 * each),
      { signal: t.signal, interval: 100 },
    );
    const files = ['first', 'second'].map((name) => ({
      test: join(directory.path, `${name}.test.ts`),
      output: join(directory.path, `${name}.json`),
    }));
    for (const file of files)
      await writeFile(
        file.test,
        `
  import { test } from 'node:test';
  import { writeFile } from 'node:fs/promises';
  import sql from ${JSON.stringify(import.meta.resolve('mssql'))};
  import { SqlServer } from ${JSON.stringify(new URL('./sqlserver.ts', import.meta.url).href)};
  test('takes ${each} databases at once', { timeout: 300000 }, async () => {
    const fixture = new SqlServer({ environment: process.env, labels: ${JSON.stringify(labels)} });
    const databases = await Promise.all(Array.from({ length: ${each} }, () => fixture.database()));
    const taken = [];
    for (const database of databases) {
      const pool = await new sql.ConnectionPool(database.config).connect();
      try {
        const { recordset } = await pool.request().query("SELECT CONCAT(DB_ID(), '/', CONVERT(nvarchar(30), create_date, 126)) AS id FROM sys.databases WHERE name = DB_NAME()");
        taken.push(recordset[0].id);
      } finally {
        await pool.close();
      }
    }
    await writeFile(${JSON.stringify(file.output)}, JSON.stringify(taken));
    await Promise.all(databases.map((database) => database.cleanup()));
  });
`,
      );

    // Act
    const runs = await Promise.all(files.map((file) => runFile(file.test)));

    // Assert: a database keeps its id and its create date through the rename of the take.
    assert.deepEqual(
      runs.map(({ exitCode }) => exitCode),
      files.map(() => 0),
      runs.map(({ output }) => output).join('\n'),
    );
    const taken = (
      await Promise.all(
        files.map(async (file): Promise<unknown> =>
          JSON.parse(await readFile(file.output, 'utf8')),
        ),
      )
    ).flat();
    assert.equal(taken.length, 2 * each);
    assert.equal(new Set(taken).size, 2 * each, taken.join('\n'));
  } finally {
    await removeScope(scope);
  }
});

test('while another session is in the oldest database of the stock, database() takes the next one and leaves the oldest in the stock', async (t) => {
  // Arrange: a shared server of this test's own scope with at least two databases in its stock, and a session in the oldest one.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  try {
    await using observer = await scoped.database({ signal: t.signal });
    await waitFor(async () => assert.ok((await stocked(observer)) >= 2), {
      signal: t.signal,
      interval: 100,
    });
    await using pool = await master(observer);
    const { recordset } = await pool.request().query<{
      name: string;
    }>(`SELECT TOP (1) name FROM sys.databases WHERE ${STOCK} ORDER BY create_date, name`);
    const oldest = recordset[0]?.name;
    if (oldest === undefined) throw new Error('the stock is empty');
    await using held = await connect({
      ...observer.config,
      database: oldest,
      // The pool would close its idle session after 30 s, and so leave the database before the act ends.
      pool: { min: 1 },
    });
    // A connected pool keeps its session only once a request has run on it.
    await held.request().query('SELECT 1');

    // Act
    await using database = await scoped.database({ signal: t.signal });

    // Assert
    assert.notEqual(database.database, oldest);
    assert.ok(
      await exists(observer, oldest),
      `The held database ${oldest} must keep its name`,
    );
  } finally {
    await removeScope(scope);
  }
});

test('with the stock of its shared server empty, database() creates its database', async (t) => {
  // Arrange: a shared server of this test's own scope whose stock is full, then emptied.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  const size = Math.floor((await diskMib()) / 16 / 4);
  try {
    await using observer = await scoped.database({ signal: t.signal });
    await waitFor(async () => assert.equal(await stocked(observer), size), {
      signal: t.signal,
      interval: 100,
    });
    await emptyStock(observer);
    await using clock = await master(observer);
    const { recordset } = await clock
      .request()
      .query<{ now: Date }>('SELECT SYSDATETIME() AS now');
    const before = recordset[0]?.now;
    assert.ok(before);

    // Act
    await using database = await scoped.database({ signal: t.signal });

    // Assert
    const { recordset: created } = await clock
      .request()
      .input('name', database.database)
      .query<{
        created: Date;
      }>('SELECT create_date AS created FROM sys.databases WHERE name = @name');
    const [row] = created;
    assert.ok(row, 'The server must have the database');
    assert.ok(
      row.created >= before,
      `The database must be created after the call, at ${before.toISOString()} or later: ${row.created.toISOString()}`,
    );
  } finally {
    await removeScope(scope);
  }
});

test("with the stock empty, a database() whose CREATE DATABASE waits on model past SQL Server's 20.6 s rejects with error 1807 of the CREATE, not with the error of a statement after it", async (t) => {
  // Arrange: a shared server of this test's own scope whose stock is full, a session in model until the create ends, then the stock emptied.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  const size = Math.floor((await diskMib()) / 16 / 4);
  try {
    await using observer = await scoped.database({ signal: t.signal });
    await waitFor(async () => assert.equal(await stocked(observer), size), {
      signal: t.signal,
      interval: 100,
    });
    await using _model = await holdModel(observer);
    await emptyStock(observer);

    // Act
    const created = scoped.database({ signal: t.signal });

    // Assert
    await assert.rejects(created, {
      number: 1807,
      message:
        "Could not obtain exclusive lock on database 'model'. Retry the operation later.",
    });
  } finally {
    await removeScope(scope);
  }
});

/** The rejection of `promise`, which must reject. */
const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => assert.fail('The call must reject'),
    (error: unknown) => error,
  );

test("a database() whose connection to master the running shared server refuses after its readiness rejects with the container's state and the last lines of its output, with the error of the connection as its cause", async (t) => {
  // Arrange: a shared server of this test's own scope, and a logon trigger that refuses the third login of mssql after it exists. connect() of mssql logs in twice, once for a test connection that it closes and once for the connection of its first request, so the readiness query of the next database() makes the first two logins and its connection to master the third. A sequence counts them, since the refusal rolls back a write to a table.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  try {
    let containerId: string;
    let config: SqlServerDatabase['config'];
    {
      await using armed = await scoped.database({ signal: t.signal });
      containerId = armed.containerId;
      config = armed.config;
    }
    // The drop of the disposal logs in through mssql, so the trigger comes after it.
    {
      await using pool = await connect({ ...config, database: 'master' });
      await pool
        .request()
        .batch('CREATE SEQUENCE dbo.mssql_logins START WITH 1;');
      await pool.request()
        .batch(`CREATE TRIGGER refuse_third_mssql_login ON ALL SERVER FOR LOGON AS
BEGIN
  IF APP_NAME() = N'node-mssql'
  BEGIN
    DECLARE @login bigint = NEXT VALUE FOR master.dbo.mssql_logins;
    IF @login = 3 ROLLBACK;
  END
END`);
    }

    // Act
    const error = await rejection(scoped.database({ signal: t.signal }));

    // Assert
    assert.ok(Error.isError(error));
    const newline = error.message.indexOf('\n');
    const { cause } = error;
    assert.deepEqual(
      {
        facts: error.message.slice(0, newline),
        cause:
          cause instanceof sql.ConnectionError
            ? { code: cause.code, message: cause.message }
            : cause,
      },
      {
        facts: `A connection to container ${containerId} failed. The container is running. The last lines of its output:`,
        cause: {
          code: 'ELOGIN',
          message: "Logon failed for login 'sa' due to trigger execution.",
        },
      },
    );
    // The trigger refused the login. SQL Server writes this line after it closes the login, so the output in the error, read at the failure, can end before it (#7362).
    const container = await (
      await docker.client()
    ).containers.find(containerId);
    assert.ok(container, 'The shared server must have a container');
    await forLogMessage(
      "Logon failed for login 'sa' due to trigger execution.",
    )({ container }, t.signal);
  } finally {
    await removeScope(scope);
  }
});

// Compile-only assertions: deliberately invalid code must never execute.
function checkTypes(database: SqlServerDatabase) {
  // mssql takes the config as it is.
  const config: sql.config = database.config;
  // @ts-expect-error The handle gives no pool: the test owns each client it builds.
  const pool: keyof typeof database = 'pool';
  // @ts-expect-error The config names the database of the handle.
  database.config.database = 'other';
  return [config, pool];
}

test('the types give the config of a SQL Server handle to mssql, and no pool and no other database', () => {
  // The claims are the @ts-expect-error lines above, which the typecheck target proves.
  assert.equal(typeof checkTypes, 'function');
});
