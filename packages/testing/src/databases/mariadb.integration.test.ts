import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import mariadb, { SqlError } from 'mariadb';

import { Latency, Proxy } from '@zukhruf/chaos';
import { Server, TcpEndpoint } from '@zukhruf/net';

import { waitFor } from '../async/wait-for.ts';
import { DockerTestbed } from '../docker/index.ts';
import { Mariadb, type MariadbDatabase, mariadbPool } from './mariadb.ts';

const docker = new DockerTestbed({ environment: process.env });
test('a dedicated MariaDB server gives the official driver its requested database and leaves with its container', async () => {
  const database = `owned_${randomUUID().replaceAll('-', '')}`;
  const server = await new Mariadb({
    environment: process.env,
    database,
  }).start();
  const id = server.containerId;
  {
    await using owned = server;
    const client = await docker.client();
    const image = (await (await client.containers.find(id))?.inspect())?.Config
      ?.Image;
    assert.equal(image, 'mariadb:lts');
    assert.equal(owned.image, image);
    {
      await using connection = await mariadb.createConnection(
        owned.connectionString,
      );

      const [row] = await connection.query<{ version: string; name: string }[]>(
        'SELECT VERSION() AS version, DATABASE() AS name',
      );
      assert.match(String(row?.version), /MariaDB/);
      assert.equal(row?.name, database);
    }
    assert.deepEqual(await owned.query('SELECT 42 AS value, NULL AS missing'), [
      { value: '42', missing: null },
    ]);
  }
  // The disposal awaits the forced removal of the container.
  const client = await docker.client();
  assert.equal(await client.containers.find(id), undefined);
});

const mariadbServer = new Mariadb({ environment: process.env });

test("a shared server takes an eighth of the engine's memory as its data directory, at least 512 MiB, and that over 4 MiB as max_connections, at least 151, and has no memory limit", async () => {
  // Arrange
  const { MemTotal = 0 } = await (await docker.client()).info();
  const mebibytes = Math.max(512, Math.floor(MemTotal / 8 / 2 ** 20));
  const connections = Math.max(151, Math.floor(MemTotal / 8 / (4 * 2 ** 20)));

  // Act
  await using database = await mariadbServer.database();

  // Assert
  const container = await (
    await docker.client()
  ).containers.find(database.containerId);
  assert.ok(container, 'The shared server must have a container');
  const { stdout } = await container.exec({
    Cmd: ['df', '-kP', '/var/lib/mysql'],
  });
  const [row] = await database.query('SELECT @@max_connections AS n');
  assert.deepEqual(
    {
      connections: Number(row?.n),
      diskKib: Number(stdout.trim().split('\n').at(-1)?.split(/\s+/)[1]),
      memory: (await container.inspect()).HostConfig?.Memory,
    },
    {
      connections,
      diskKib: mebibytes * 1024,
      memory: 0,
    },
  );
});

/**
 * The sessions on the server of `observer` whose database is `name`, or only
 * those whose id is in `ids`, and whether the database `name` exists.
 */
async function serverState(
  observer: MariadbDatabase,
  name: string,
  ids?: (number | null)[],
) {
  const [row] = await observer
    .pool()
    .query<{ sessions: bigint; found: bigint }[]>(
      `SELECT
       (SELECT COUNT(*) FROM information_schema.PROCESSLIST
          WHERE ${ids === undefined ? 'DB = ?' : 'ID IN (?)'}) AS sessions,
       (SELECT COUNT(*) FROM information_schema.SCHEMATA
          WHERE SCHEMA_NAME = ?) AS found`,
      [ids ?? name, name],
    );
  if (row === undefined) throw new Error('COUNT(*) answers one row');
  return { sessions: Number(row.sessions), exists: Number(row.found) === 1 };
}

/** Waits until the session `id` waits for a user lock. */
async function untilItWaits(
  observer: MariadbDatabase,
  id: number | null,
  signal: AbortSignal,
) {
  await waitFor(
    async () => {
      const [row] = await observer.pool().query<{ waiting: bigint }[]>(
        `SELECT COUNT(*) AS waiting FROM information_schema.PROCESSLIST
           WHERE ID = ? AND STATE = 'User lock'`,
        [id],
      );
      assert.equal(Number(row?.waiting), 1);
    },
    { signal },
  );
}

test('the disposal of a database waits until the server has ended each connection that is still checked out, and then drops the database', async (t) => {
  // Arrange: a leaked connection waits for a lock, through a proxy that forwards what clients send 1 s late.
  await using observer = await mariadbServer.database();
  await using proxy = new Proxy(observer, { clock: globalThis });
  await using hop = await new Server(proxy.forward, {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  const lock = randomUUID();
  await using holder = await observer.pool().getConnection();
  await holder.query('SELECT GET_LOCK(?, 0)', [lock]);
  const database = await mariadbServer.database();
  // The kill connects through the proxy too, so its handshake takes seconds.
  const pool = database.pool({
    host: hop.address.address,
    port: hop.address.port,
  });
  const waiter = await pool.getConnection();
  const leaked = waiter.query('SELECT GET_LOCK(?, 600)', [lock]);
  leaked.catch(() => undefined);
  await untilItWaits(observer, waiter.threadId, t.signal);
  proxy.add(new Latency({ stream: 'upstream', latency: 1_000 }));

  // Act
  const disposal = database.cleanup();

  // Assert
  await assert.rejects(disposal, {
    message:
      'The disposal destroyed 1 connection of a pool of this database that was still checked out.',
  });
  // Only the leaked session: mariadb destroys an idle socket right after COM_QUIT, so the proxy still holds the goodbye of the idle ones.
  assert.deepEqual(
    await serverState(observer, database.database, [waiter.threadId]),
    { sessions: 0, exists: false },
  );
  await assert.rejects(leaked, { code: 'ER_SOCKET_UNEXPECTED_CLOSE' });
});

test('the disposal of a MariaDB database ends the connections that are still checked out, drops the database, and then rejects with their count', async (t) => {
  // Arrange: one leaked connection is idle, one waits for a lock that another session holds, and the test destroyed a third.
  await using observer = await mariadbServer.database();
  const lock = randomUUID();
  await using holder = await observer.pool().getConnection();
  await holder.query('SELECT GET_LOCK(?, 0)', [lock]);
  const database = await mariadbServer.database();
  const pool = database.pool();
  await pool.getConnection();
  const waiter = await pool.getConnection();
  const leaked = waiter.query('SELECT GET_LOCK(?, 600)', [lock]);
  leaked.catch(() => undefined);
  await untilItWaits(observer, waiter.threadId, t.signal);
  (await pool.getConnection()).destroy();

  // Act
  const disposal = database.cleanup();

  // Assert
  await assert.rejects(disposal, {
    message:
      'The disposal destroyed 2 connections of a pool of this database that were still checked out.',
  });
  assert.deepEqual(await serverState(observer, database.database), {
    sessions: 0,
    exists: false,
  });
  await assert.rejects(leaked, { code: 'ER_SOCKET_UNEXPECTED_CLOSE' });
});

test('a pool of a MariaDB database connects through a link whose handshake takes longer than 1 s', async () => {
  // Arrange: the proxy forwards what the client sends 1.5 s late, as a slow link to an ssh:// engine does.
  await using database = await mariadbServer.database();
  await using proxy = new Proxy(database, { clock: globalThis });
  await using hop = await new Server(proxy.forward, {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  proxy.add(new Latency({ stream: 'upstream', latency: 1_500 }));
  const pool = database.pool({
    host: hop.address.address,
    port: hop.address.port,
  });

  // Act
  const [row] = await pool.query<{ one: number }[]>('SELECT 1 AS one');

  // Assert
  assert.equal(row?.one, 1);
});

test("the driver connects with a MariaDB database's connection string through a link whose handshake takes longer than 1 s", async () => {
  // Arrange: the driver's own connectTimeout is 1 s; the proxy forwards what the client sends 1.5 s late.
  await using database = await mariadbServer.database();
  await using proxy = new Proxy(database, { clock: globalThis });
  await using hop = await new Server(proxy.forward, {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  proxy.add(new Latency({ stream: 'upstream', latency: 1_500 }));
  const url = new URL(database.connectionString);
  url.hostname = hop.address.address;
  url.port = String(hop.address.port);

  // Act
  await using connection = await mariadb.createConnection(url.href);

  // Assert
  const [row] = await connection.query<{ one: number }[]>('SELECT 1 AS one');
  assert.equal(row?.one, 1);
});

test('a MariaDB pool whose options set connectTimeout gives up after that time', async () => {
  // Arrange
  await using database = await mariadbServer.database();
  await using proxy = new Proxy(database, { clock: globalThis });
  await using hop = await new Server(proxy.forward, {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  proxy.add(new Latency({ stream: 'upstream', latency: 1_500 }));
  const pool = database.pool({
    host: hop.address.address,
    port: hop.address.port,
    connectTimeout: 500,
    acquireTimeout: 1_000,
  });

  // Act
  const failure = await pool.query('SELECT 1').then(
    () => assert.fail('The pool must not connect within 500 ms'),
    (error: unknown) => error,
  );

  // Assert: nested properties of assert.rejects compare by deep equality, so the cause is matched by hand.
  assert.ok(Error.isError(failure));
  assert.ok(failure.cause instanceof SqlError);
  // The driver reads the time it waited from Date.now(), whose whole
  // milliseconds can show the 500 ms timer as 499 ms (CI of e4f5e61d).
  assert.match(
    String(failure.cause.sqlMessage),
    /^Connection timeout: failed to create socket after (?:499|5\d\d)ms$/,
  );
});

test('a MariaDB database whose disposal started gives no pool', async () => {
  // Arrange
  const database = await mariadbServer.database();
  await database[Symbol.asyncDispose]();

  // Act & Assert
  assert.throws(() => database.pool(), {
    message: 'The disposal of this database has started.',
  });
});

test('a dedicated MariaDB server ends the pools of its handle before it removes its container', async () => {
  // Arrange
  const errors: Error[] = [];
  {
    await using server = await new Mariadb({
      environment: process.env,
    }).start();
    const pool = server.pool({ connectionLimit: 3 });
    const connections = await Promise.all(
      Array.from({ length: 3 }, () => pool.getConnection()),
    );
    for (const connection of connections) {
      connection.on('error', (error) => {
        errors.push(error);
      });
      await connection.release();
    }

    // Act: the end of the scope disposes the server.
  }

  // Assert
  assert.deepEqual(
    errors.map((error) => error.message),
    [],
    'A connection of the pool lost its server while the container was removed',
  );
});

test("mariadbPool's disposal ends a connection that is still checked out, and rejects with the count", async () => {
  // Arrange
  await using observer = await mariadbServer.database();
  await using database = await mariadbServer.database();
  const helper = mariadbPool({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
  });
  const leaked = await helper.pool.getConnection();

  // Act & Assert
  await assert.rejects(async () => helper[Symbol.asyncDispose](), {
    message:
      'The disposal destroyed 1 connection of a pool that was still checked out.',
  });
  assert.deepEqual(
    await serverState(observer, database.database, [leaked.threadId]),
    { sessions: 0, exists: true },
  );
});

// Compile-only assertions: deliberately invalid calls must never execute.
function checkTypes(database: MariadbDatabase) {
  const pool = database.pool();
  // @ts-expect-error The disposal of the handle ends the pool, not `await using`.
  const asyncDispose: keyof typeof pool = Symbol.asyncDispose;
  // @ts-expect-error Nor does Symbol.dispose, which `await using` also takes.
  const dispose: keyof typeof pool = Symbol.dispose;
  // @ts-expect-error The disposal of the handle ends the pool, not the test.
  const end: keyof typeof pool = 'end';
  // @ts-expect-error The handle names the user of its pools.
  database.pool({ user: 'other' });
  return [asyncDispose, dispose, end];
}

test('the types give the pool of a MariaDB handle no end of its own, and no user', () => {
  // The claims are the @ts-expect-error lines above, which the typecheck target proves.
  assert.equal(typeof checkTypes, 'function');
});
