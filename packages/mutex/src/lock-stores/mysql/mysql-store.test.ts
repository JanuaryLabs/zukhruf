import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import mysql from 'mysql2/promise';

import { waitFor } from '@zukhruf/testing/async';
import { Mysql, type MysqlPool, mysqlPool } from '@zukhruf/testing/mysql';

import { Mutex } from '../../index.ts';
import { uniqueKey } from '../../testing/contract/keys.ts';
import { hold } from '../../testing/hold.ts';
import { MysqlStore } from './index.ts';

/**
 * The first tests are design errors that the probes of MysqlStore found. The
 * name of each test says what the wrong design broke. The last tests are the
 * contract of a lock store.
 */

const table = 'mutex_tokens';
const heartbeatInterval = 200;

/** A new database with the token table that the app creates before it starts. */
async function mysqlDatabase() {
  const database = await new Mysql({ environment: process.env }).database();
  {
    await using owner = await mysql.createConnection(database.connectionString);

    await owner.query(`CREATE TABLE ${table} (id BIGINT UNSIGNED NOT NULL)`);
    await owner.query(`INSERT INTO ${table} VALUES (0)`);
  }
  return database;
}

const storeOver = (pool: Pick<MysqlPool, 'getConnection'>) =>
  new MysqlStore({
    connect: () => pool.getConnection(),
    table,
    heartbeatInterval,
    clock: globalThis,
  });

test('a wait outlasts the max_execution_time of its session', async (t) => {
  // Arrange: the app's sessions stop each SELECT after 300 ms.
  await using database = await mysqlDatabase();
  const holderPool = database.pool();
  const waiterPool = database.pool();
  const key = uniqueKey();
  // The holder's heartbeat outlasts the hold: under load, a late beat would lose its lease.
  const holder = await hold(
    new Mutex(
      new MysqlStore({
        connect: () => holderPool.getConnection(),
        table,
        heartbeatInterval: 10_000,
        clock: globalThis,
      }),
    ),
    key,
  );
  const limited = async () => {
    const session = await waiterPool.getConnection();
    await session.query('SET SESSION max_execution_time = 300');
    return session;
  };
  const waiter = new MysqlStore({
    connect: limited,
    table,
    heartbeatInterval,
    clock: globalThis,
  });
  const waiting = new Mutex(waiter).acquire(key, async () => 'ran');

  // Act: the holder keeps the key longer than the time limit. The server stops
  // a statement that began after the wait at the same limit.
  await waitFor(
    async () => {
      const [rows] = await holderPool.query(
        "SELECT ID FROM information_schema.PROCESSLIST WHERE STATE = 'User lock' AND DB = DATABASE()",
      );
      assert.ok(Array.isArray(rows));
      assert.equal(rows.length, 1);
    },
    { signal: t.signal },
  );
  const later = await limited();
  const [stopped] = await later.query('SELECT SLEEP(600) AS stopped');
  later.release();
  // The wait settles before the database's scope ends, also when the release throws.
  const [released] = await Promise.allSettled([holder.release(), waiting]);

  // Assert
  assert.deepEqual(stopped, [{ stopped: 1 }]);
  if (released.status === 'rejected') throw released.reason;
  assert.equal(
    await waiting,
    'ran',
    'The wait for the key must not end at the time limit of a statement',
  );
});

test('a key longer than 64 characters is a lock', async () => {
  // Arrange
  await using database = await mysqlDatabase();
  const pool = database.pool();
  const key = `${'report:'.repeat(20)}${randomUUID()}`;
  const store = storeOver(pool);
  const holder = await hold(new Mutex(store), key);
  try {
    // Act
    const held = await storeOver(pool).isHeld(key);

    // Assert
    assert.equal(held, true, 'A long key must be held like a short key');
  } finally {
    await holder.release();
  }
});

test('a token table without its row fails the acquire instead of repeating a token', async () => {
  // Arrange: the row of the token table is gone, and the session already gave a token.
  await using database = await mysqlDatabase();
  const pool = database.pool({ connectionLimit: 1 });
  const mutex = new Mutex(storeOver(pool));
  const key = uniqueKey();
  await mutex.acquire(key, async () => {});
  const owner = await mysql.createConnection(database.connectionString);
  await owner.query(`DELETE FROM ${table}`);
  await owner.end();

  // Act
  const acquired = mutex.acquire(key, async (lease) => lease.token);

  // Assert
  await assert.rejects(
    acquired,
    /exactly one row/,
    'A token table with no row must not give the token of the last grant again',
  );
  assert.equal(
    await storeOver(pool).isHeld(key),
    false,
    'A failed token must release the key',
  );
});

test('a user with only SELECT and UPDATE on the token table can acquire', async () => {
  // Arrange: root made the table; the app's user may read and update it, and create nothing.
  await using database = await mysqlDatabase();
  const user = `mutex_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const owner = await mysql.createConnection(database.connectionString);
  try {
    await owner.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'app'`);
    await owner.query(
      `GRANT SELECT, UPDATE ON \`${database.database}\`.${table} TO '${user}'@'%'`,
    );

    await using app = mysqlPool({
      host: database.host,
      port: database.port,
      database: database.database,
      user,
      password: 'app',
    });

    // Act
    const token = await new Mutex(storeOver(app.pool)).acquire(
      uniqueKey(),
      async (lease) => lease.token,
    );

    // Assert
    assert.equal(token.value, 1n);
  } finally {
    // A user belongs to the server, not to the database of the test.
    await owner.query(`DROP USER '${user}'@'%'`);
    await owner.end();
  }
});
