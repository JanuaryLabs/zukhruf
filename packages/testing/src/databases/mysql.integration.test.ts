import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { Latency, Proxy } from '@testrig/chaos';
import { type RowDataPacket } from 'mysql2/promise';

import { Server, TcpEndpoint } from '@zukhruf/net';

import { waitFor } from '../async/wait-for.ts';
import { Mysql, type MysqlDatabase } from './mysql.ts';

const mysqlServer = new Mysql({ environment: process.env });

/** The sessions on the server of `observer` whose database is `name`, and whether that database exists. */
async function serverState(observer: MysqlDatabase, name: string) {
  const [[row]] = await observer.pool().query<RowDataPacket[]>(
    `SELECT
       (SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE DB = ?) AS sessions,
       (SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?) AS found`,
    [name, name],
  );
  return {
    sessions: Number(row?.['sessions']),
    exists: Number(row?.['found']) === 1,
  };
}

test('the disposal of a database waits until the server has closed every connection of its pools, and then drops the database', async () => {
  // Arrange: four idle connections of a pool that reaches the server through a proxy that forwards their Quit 1 s late.
  await using observer = await mysqlServer.database();
  await using proxy = new Proxy(observer, { clock: globalThis });
  await using hop = await new Server(proxy.forward, {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  let name: string;
  {
    await using database = await mysqlServer.database();
    name = database.database;
    const pool = database.pool({
      host: hop.address.address,
      port: hop.address.port,
      connectionLimit: 4,
    });
    const connections = await Promise.all(
      Array.from({ length: 4 }, () => pool.getConnection()),
    );
    for (const connection of connections) connection.release();
    assert.equal(
      hop.connections,
      4,
      'The pool must reach the server through the proxy',
    );
    proxy.add(new Latency({ stream: 'upstream', latency: 1_000 }));

    // Act: the end of the scope disposes the database.
  }

  // Assert
  assert.deepEqual(await serverState(observer, name), {
    sessions: 0,
    exists: false,
  });
});

test('the disposal of a database destroys the connections that are still checked out, drops the database, and then rejects with their count', async (t) => {
  // Arrange: one leaked connection is idle, one waits for a lock that another session holds, and the test destroyed a third.
  await using observer = await mysqlServer.database();
  const lock = randomUUID();
  await using holder = await observer.pool().getConnection();
  await holder.query('SELECT GET_LOCK(?, 0)', [lock]);
  const database = await mysqlServer.database();
  const pool = database.pool();
  await pool.getConnection();
  const waiter = await pool.getConnection();
  const leaked = waiter.query('SELECT GET_LOCK(?, 600)', [lock]);
  leaked.catch(() => undefined);
  await waitFor(
    async () => {
      const [[row]] = await holder.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS waiting FROM information_schema.PROCESSLIST
         WHERE ID = ? AND STATE = 'User lock'`,
        [waiter.threadId],
      );
      assert.equal(Number(row?.['waiting']), 1);
    },
    { signal: t.signal },
  );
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
  await assert.rejects(leaked, { code: 'ER_QUERY_INTERRUPTED' });
});
