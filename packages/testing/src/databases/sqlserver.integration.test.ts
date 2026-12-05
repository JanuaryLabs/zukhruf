import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import sql from 'mssql';

import { Latency, Proxy } from '@zukhruf/chaos';
import { Server, TcpEndpoint } from '@zukhruf/net';

import { waitFor } from '../async/wait-for.ts';
import { DockerTestbed } from '../docker/index.ts';
import { VERIFICATION, removeScope } from '../testing/verification-scope.ts';
import { SqlServer, type SqlServerDatabase } from './sqlserver.ts';

const sqlServer = new SqlServer({ environment: process.env });
const docker = new DockerTestbed({ environment: process.env });

/** A tedious connection of a pool, as tarn gives it. */
type PoolConnection = Parameters<sql.ConnectionPool['pool']['release']>[0];

/** Whether the server of `observer` has a database named `name`. */
async function exists(
  observer: SqlServerDatabase,
  name: string,
): Promise<boolean> {
  const pool = await observer.pool();
  const { recordset } = await pool
    .request()
    .input('name', name)
    .query<{ id: number | null }>('SELECT DB_ID(@name) AS id');
  return recordset[0]?.id !== null;
}

/** Records each connection that `pool` makes from now on, and each error of the pool and of its connections. */
function watch(pool: sql.ConnectionPool) {
  const errors: Error[] = [];
  const connections: PoolConnection[] = [];
  pool.on('error', (error: Error) => errors.push(error));
  pool.pool.on('createSuccess', (_id, connection) => {
    connections.push(connection);
    connection.on('error', (error) => errors.push(error));
  });
  return { errors, connections };
}

/** Runs `count` statements at once, so the pool makes `count` connections. */
const busy = (pool: sql.ConnectionPool, count: number) =>
  Promise.all(
    Array.from({ length: count }, () =>
      pool.request().query("WAITFOR DELAY '00:00:00.200'"),
    ),
  );

test("a shared server keeps the default workers of the engine's CPUs, with 1024 MB and 4 MiB for each worker as its memory limit, a 2 GiB disk, and no memory limit on its container", async () => {
  // Arrange: Microsoft's default for 64 bits, which a limit of 2048 MB or less halves.
  const { NCPU = 0 } = await (await docker.client()).info();
  const workers = NCPU <= 4 ? 512 : 512 + (NCPU - 4) * (NCPU <= 64 ? 16 : 32);
  const limitMb = 1024 + workers * 4;

  // Act
  await using database = await sqlServer.database();

  // Assert
  const pool = await database.pool();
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
      container: (await container.inspect())?.HostConfig?.Memory,
    },
    {
      workers,
      memory: limitMb,
      diskKib: 2 * 1024 ** 2,
      container: 0,
    },
  );
});

test('a SQL Server database stays open with no connection: its create turns off AUTO_CLOSE, which Express turns on for each new database', async () => {
  // Act
  await using database = await sqlServer.database();

  // Assert
  const pool = await database.pool();
  const { recordset } = await pool
    .request()
    .query<{ autoClose: boolean }>(
      'SELECT is_auto_close_on AS autoClose FROM sys.databases WHERE name = DB_NAME()',
    );
  assert.deepEqual(recordset, [{ autoClose: false }]);
});

test('the disposal of a SQL Server database closes every connection of its pools before the drop, so no connection gets the error of the drop', async () => {
  // Arrange: four idle connections of a pool that reaches the server through a proxy that forwards their goodbye 1 s late.
  await using observer = await sqlServer.database();
  await using proxy = new Proxy(observer, { clock: globalThis });
  let accepted = 0;
  await using hop = await new Server(
    (socket) => {
      accepted += 1;
      proxy.forward(socket);
    },
    { allowHalfOpen: true },
  ).serve(new TcpEndpoint());
  let name: string;
  let watched: ReturnType<typeof watch>;
  {
    await using database = await sqlServer.database();
    name = database.database;
    const pool = await database.pool({
      server: hop.address.address,
      port: hop.address.port,
      pool: { max: 4 },
    });
    watched = watch(pool);
    await busy(pool, 4);
    assert.equal(
      accepted,
      5,
      'The pool must reach the server through the proxy: the probe of connect() and four connections',
    );
    proxy.add(new Latency({ stream: 'upstream', latency: 1_000 }));

    // Act: the end of the scope disposes the database.
  }

  // Assert
  assert.deepEqual(
    watched.errors.map((error) => error.message),
    [],
    'A connection of the pool got an error while the database was dropped',
  );
  assert.deepEqual(
    watched.connections.map((connection) => connection.closed),
    [true, true, true, true],
  );
  assert.equal(await exists(observer, name), false);
});

test('the disposal of a SQL Server database closes the connections that are still checked out, drops the database, and then rejects with their count', async (t) => {
  // Arrange: one leaked connection holds a transaction, and one waits in a statement that does not end.
  await using observer = await sqlServer.database();
  const database = await sqlServer.database();
  const pool = await database.pool({ requestTimeout: 0 });
  await pool.transaction().begin();
  const waiting = pool
    .request()
    .query("WAITFOR DELAY '00:10:00'")
    .catch((error: unknown) => error);
  await waitFor(() => assert.equal(pool.borrowed, 2), { signal: t.signal });

  // Act
  const disposal = database.cleanup();

  // Assert
  await assert.rejects(disposal, {
    message:
      'The disposal destroyed 2 connections of a pool of this database that were still checked out.',
  });
  assert.ok(Error.isError(await waiting));
  assert.equal(await exists(observer, database.database), false);
});

test('the disposal of a SQL Server database does not fail when the test closed a pool itself', async () => {
  // Arrange
  await using observer = await sqlServer.database();
  let name: string;
  {
    await using database = await sqlServer.database();
    name = database.database;
    const pool = await database.pool();
    await pool.request().query('SELECT 1');
    await pool.close();

    // Act: the end of the scope disposes the database.
  }

  // Assert: the disposal resolved.
  assert.equal(await exists(observer, name), false);
});

test('a SQL Server database whose disposal started gives no pool', async () => {
  // Arrange
  const database = await sqlServer.database();
  await database[Symbol.asyncDispose]();

  // Act & Assert
  await assert.rejects(database.pool(), {
    message: 'The disposal of this database has started.',
  });
});

test('a dedicated SQL Server closes the pools of its handle before it removes its container', async () => {
  // Arrange
  let watched: ReturnType<typeof watch>;
  {
    await using server = await new SqlServer({
      environment: process.env,
    }).start();
    const pool = await server.pool({ pool: { max: 3 } });
    watched = watch(pool);
    await busy(pool, 3);

    // Act: the end of the scope disposes the server.
  }

  // Assert
  assert.deepEqual(
    watched.errors.map((error) => error.message),
    [],
    'A connection of the pool lost its server while the container was removed',
  );
  assert.deepEqual(
    watched.connections.map((connection) => connection.closed),
    [true, true, true],
  );
});

test(
  "while a session holds model past mssql's 15 s request timeout, a burst of databases on one shared server waits with one CREATE DATABASE in the queue of model's lock, and each database is created once model is free",
  { todo: '#7297' },
  async (t) => {
    // Arrange: a shared server of this test's own scope, and a session in model. SQL Server copies model into each new database under an exclusive lock on model, and a CREATE DATABASE that waits about 20.6 s for that lock fails with error 1807 (#7297).
    const scope = randomUUID();
    const scoped = new SqlServer({
      environment: process.env,
      labels: { [VERIFICATION]: scope },
    });
    // Each step names itself in the test's output and in its failure, since a wait of one step can last until the test's limit.
    const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      t.diagnostic(name);
      try {
        return await run();
      } catch (error) {
        throw new Error(`The step "${name}" failed`, { cause: error });
      }
    };
    try {
      await using observer = await step('create the observer', () =>
        scoped.database({ signal: t.signal }),
      );
      const observing = await observer.pool();
      const holder = await step('hold a session in model', async () => {
        const pool = await new sql.ConnectionPool({
          server: observer.host,
          port: observer.port,
          user: observer.user,
          password: observer.password,
          database: 'model',
          options: { encrypt: false, trustServerCertificate: true },
          // The pool would close its idle session after 30 s, and so free model before the hold ends.
          pool: { min: 1 },
        }).connect();
        // A connected pool keeps its session only once a request has run on it.
        await pool.request().query('SELECT 1');
        return pool;
      });
      const size = 5;
      let burst: Promise<SqlServerDatabase>[] = [];
      try {
        // Act
        burst = Array.from({ length: size }, () =>
          scoped.database({ signal: t.signal }),
        );
        // Only the sessions of this process count: SQL Server's own sessions also wait on locks in master. waited: how long the create on model has waited by SQL Server's own clock, as the observer's polls can lag behind it.
        const count = async () => {
          const { recordset } = await observing
            .request()
            .input('process', process.pid).query<{
            model: number;
            behind: number;
            waited: number | null;
          }>(`SELECT
  COUNT(DISTINCT CASE WHEN locks.resource_type = 'DATABASE' AND locks.resource_database_id = DB_ID('model') THEN locks.request_session_id END) AS model,
  COUNT(DISTINCT CASE WHEN NOT (locks.resource_type = 'DATABASE' AND locks.resource_database_id = DB_ID('model')) THEN locks.request_session_id END) AS behind,
  CAST(MAX(CASE WHEN locks.resource_type = 'DATABASE' AND locks.resource_database_id = DB_ID('model') THEN tasks.wait_duration_ms END) AS int) AS waited
FROM sys.dm_tran_locks AS locks
JOIN sys.dm_exec_sessions AS sessions ON sessions.session_id = locks.request_session_id
LEFT JOIN sys.dm_os_waiting_tasks AS tasks ON tasks.resource_address = locks.lock_owner_address
WHERE locks.request_status = 'WAIT' AND sessions.host_process_id = @process`);
          const [counted] = recordset;
          assert.ok(counted);
          return counted;
        };
        // A create that rejects before one waits on model ends the wait. The poll then stops, and its last check ends before the observer closes its pool.
        const polling = new AbortController();
        let checking: Promise<unknown> = Promise.resolve();
        // 17.5 s of the first create's wait on model: past mssql's 15 s, before SQL Server's 20.6 s. The wait was at most `waited` when the read was sent, so model is free before 17.5 s of it however late the read returns.
        const release = await step(
          'wait until a create waits on model',
          async () => {
            try {
              return await Promise.race([
                waitFor(
                  async () => {
                    const sent = performance.now();
                    const counted = count();
                    checking = counted;
                    const { model, waited } = await counted;
                    assert.notEqual(model, 0);
                    assert.ok(waited !== null);
                    return sent + 17_500 - waited;
                  },
                  {
                    signal: AbortSignal.any([t.signal, polling.signal]),
                    interval: 10,
                  },
                ),
                Promise.all(burst).then(() => {
                  throw new Error(
                    'Each create of the burst ended before one waited on model',
                  );
                }),
              ]);
            } finally {
              polling.abort();
              await checking.catch(() => undefined);
            }
          },
        );
        await step("hold model past mssql's request timeout", () =>
          setTimeout(release - performance.now(), undefined, {
            signal: t.signal,
          }),
        );
        const waits = await step('count the creates that wait', count);
        await holder.close();
        const settled = await step('settle the burst', () =>
          Promise.allSettled(burst),
        );

        // Assert
        assert.deepEqual(
          {
            model: waits.model,
            behind: waits.behind >= 1,
            rejected: settled.flatMap((result) =>
              result.status === 'rejected' ? [String(result.reason)] : [],
            ),
          },
          { model: 1, behind: true, rejected: [] },
          `${waits.behind} sessions waited behind the create in the queue of model's lock`,
        );
        for (const result of settled)
          if (result.status === 'fulfilled')
            assert.equal(await exists(observer, result.value.database), true);
      } finally {
        await holder.close();
        await Promise.all(
          (await Promise.allSettled(burst)).flatMap((result) =>
            result.status === 'fulfilled' ? [result.value.cleanup()] : [],
          ),
        );
      }
    } finally {
      await removeScope(scope);
    }
  },
);

test("a SQL Server database whose CREATE DATABASE waits on model past SQL Server's 20.6 s rejects with error 1807 of the CREATE, not with the error of a statement after it", async (t) => {
  // Arrange: a shared server of this test's own scope, and a session in model until the create ends.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  try {
    await using observer = await scoped.database({ signal: t.signal });
    const holder = await new sql.ConnectionPool({
      server: observer.host,
      port: observer.port,
      user: observer.user,
      password: observer.password,
      database: 'model',
      options: { encrypt: false, trustServerCertificate: true },
      // The pool would close its idle session after 30 s, and so free model before the create gives up.
      pool: { min: 1 },
    }).connect();
    try {
      // A connected pool keeps its session only once a request has run on it.
      await holder.request().query('SELECT 1');

      // Act
      const created = scoped.database({ signal: t.signal });

      // Assert
      await assert.rejects(created, {
        number: 1807,
        message:
          "Could not obtain exclusive lock on database 'model'. Retry the operation later.",
      });
    } finally {
      await holder.close();
    }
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

test('a connection to a dedicated SQL Server whose container died after start() resolved rejects with the exit code and the last lines of the output of its container, with the error of the connection as its cause', async (t) => {
  // Arrange
  await using server = await new SqlServer({
    environment: process.env,
  }).start({ signal: t.signal });
  const container = await (
    await docker.client()
  ).containers.find(server.containerId);
  assert.ok(container, 'The dedicated server must have a container');
  await container.kill();
  await container.wait({ signal: t.signal });
  // The whole output must be longer than the 100 lines that the error keeps.
  assert.ok((await container.logs()).output.split('\n').length > 100);
  const { output } = await container.logs({ tail: 100 });

  // Act
  const error = await rejection(server.pool());

  // Assert
  assert.ok(Error.isError(error));
  assert.equal(
    error.message,
    `A connection to container ${server.containerId} failed. The container exited with code 137. The last lines of its output:\n${output}`,
  );
  assert.ok(error.cause instanceof sql.ConnectionError);
});

test("a database() whose CREATE DATABASE connection the running shared server refuses after its readiness rejects with the container's state and the last lines of its output, with the error of the connection as its cause", async (t) => {
  // Arrange: a shared server of this test's own scope, and a logon trigger that refuses the third login of mssql after it exists. connect() of mssql logs in twice, once for a test connection that it closes and once for the connection of its first request, so the readiness query of the next database() makes the first two logins and its CREATE DATABASE connection the third. A sequence counts them, since the refusal rolls back a write to a table.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  try {
    let containerId: string;
    {
      await using armed = await scoped.database({ signal: t.signal });
      containerId = armed.containerId;
      const pool = await armed.pool();
      await pool
        .request()
        .batch('USE master; CREATE SEQUENCE dbo.mssql_logins START WITH 1;');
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
    assert.deepEqual(
      {
        facts: error.message.slice(0, newline),
        refused: error.message
          .slice(newline + 1)
          .includes("Logon failed for login 'sa' due to trigger execution."),
      },
      {
        facts: `A connection to container ${containerId} failed. The container is running. The last lines of its output:`,
        refused: true,
      },
    );
    assert.ok(error.cause instanceof sql.ConnectionError);
  } finally {
    await removeScope(scope);
  }
});

test('a connection to a shared SQL Server that its engine removed after it died rejects with that removal, with the error of the connection as its cause', async (t) => {
  // Arrange: a shared server of this test's own scope; the engine removes a shared server when it stops.
  const scope = randomUUID();
  const scoped = new SqlServer({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
  });
  try {
    await using database = await scoped.database({ signal: t.signal });
    const container = await (
      await docker.client()
    ).containers.find(database.containerId);
    assert.ok(container, 'The shared server must have a container');
    const removed = container.wait({ condition: 'removed', signal: t.signal });
    await container.kill();
    await removed;

    // Act
    const error = await rejection(database.pool());

    // Assert
    assert.ok(Error.isError(error));
    assert.equal(
      error.message,
      `A connection to container ${database.containerId} failed. The engine removed the container.`,
    );
    assert.ok(error.cause instanceof sql.ConnectionError);
  } finally {
    await removeScope(scope);
  }
});

// Compile-only assertions: deliberately invalid calls must never execute.
async function checkTypes(database: SqlServerDatabase) {
  // A store that takes a ConnectionPool, and tests instanceof, takes it.
  const pool: sql.ConnectionPool = await database.pool();
  // @ts-expect-error The disposal of the handle closes the pool, not `await using`.
  await using closed = await database.pool();
  // @ts-expect-error The handle names the database of its pools.
  await database.pool({ database: 'other' });
  // @ts-expect-error The tedious options cannot name another database either.
  await database.pool({ options: { database: 'other' } });
  // @ts-expect-error The handle names the user of its pools.
  await database.pool({ user: 'other' });
  // @ts-expect-error The pool is there once the promise resolves, connected.
  database.pool().request();
  void pool;
  void closed;
}
void checkTypes;
