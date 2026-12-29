import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import mariadb from 'mariadb';

import { Latency, Proxy } from '@zukhruf/chaos';
import { Server, TcpEndpoint } from '@zukhruf/net';

import { waitFor } from '../async/wait-for.ts';
import { DockerTestbed } from '../docker/index.ts';
import { Mariadb, type MariadbDatabase } from './mariadb.ts';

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

/**
 * The sessions on the server of `observer` whose id is in `ids`, and whether
 * the database `name` exists.
 */
async function serverState(
  observer: MariadbDatabase,
  name: string,
  ids: (number | null)[],
) {
  const [row] = await observer
    .pool()
    .query<{ sessions: bigint; found: bigint }[]>(
      `SELECT
       (SELECT COUNT(*) FROM information_schema.PROCESSLIST
          WHERE ID IN (?)) AS sessions,
       (SELECT COUNT(*) FROM information_schema.SCHEMATA
          WHERE SCHEMA_NAME = ?) AS found`,
      [ids, name],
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
