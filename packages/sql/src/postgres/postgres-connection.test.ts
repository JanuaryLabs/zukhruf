import assert from 'node:assert/strict';
import { once } from 'node:events';

import postgres from 'postgres';

import { untilAborted } from '@zukhruf/async';
import { suite, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import {
  Postgres,
  type PostgresDatabase,
  postgresPool,
} from '@zukhruf/testing/postgres';

import { NodePostgresQueryable } from '../pg/index.ts';
import { PostgresJsQueryable } from '../postgres-js/index.ts';
import {
  PostgresConnectionClosedError,
  type PostgresDataSource,
  type PostgresQueryable,
} from './index.ts';

interface Opened extends AsyncDisposable {
  readonly source: PostgresDataSource;
}

/** Each adapter over a pool of its driver to `database`, with at most `max` connections. */
const adapters = [
  {
    name: 'PostgresJsQueryable',
    open: (database: PostgresDatabase, max: number): Opened => {
      const sql = postgres({
        host: database.host,
        port: database.port,
        user: database.user,
        password: database.password,
        database: database.database,
        max,
      });
      return {
        source: new PostgresJsQueryable(sql),
        [Symbol.asyncDispose]: () => sql.end(),
      };
    },
  },
  {
    name: 'NodePostgresQueryable',
    open: (database: PostgresDatabase, max: number): Opened => {
      const owned = postgresPool({
        host: database.host,
        port: database.port,
        user: database.user,
        password: database.password,
        database: database.database,
        max,
      });
      return {
        source: new NodePostgresQueryable(owned.pool),
        [Symbol.asyncDispose]: () => owned[Symbol.asyncDispose](),
      };
    },
  },
];

async function backendPid(queryable: PostgresQueryable): Promise<number> {
  const [row] = await queryable.query('SELECT pg_backend_pid() AS pid', []);
  return Number(row?.['pid']);
}

/** Whether the backend `pid` runs, and how many advisory locks of key 42 the server holds in this database, as another session reads them. */
async function seen(
  observer: PostgresQueryable,
  pid: number,
): Promise<{ readonly backends: number; readonly locks: number }> {
  const [row] = await observer.query(
    "SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE pid = $1) AS backends, (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND objid = 42 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS locks",
    [pid],
  );
  return {
    backends: Number(row?.['backends']),
    locks: Number(row?.['locks']),
  };
}

void suite.each(adapters, (adapter) =>
  suite(`${adapter.name}.reserve()`, () => {
    test('a reserved connection keeps a session setting and a session advisory lock between its calls and in its transaction, and a call of the data source does not see the setting', async () => {
      // Arrange: a pool of 2, so a call of the data source runs on the other connection.
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, 2);
      await using connection = await opened.source.reserve();
      await connection.query(
        "SELECT set_config('zukhruf.marker', 'reserved', false)",
        [],
      );
      await connection.query('SELECT pg_advisory_lock(42)', []);
      const session =
        "SELECT current_setting('zukhruf.marker', true) AS marker, (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND objid = 42 AND pid = pg_backend_pid()) AS locks";

      // Act
      const [own] = await connection.query(session, []);
      const [inTransaction] = await connection.transaction(
        async (transaction) => transaction.query(session, []),
      );
      const [other] = await opened.source.query(session, []);

      // Assert
      assert.deepEqual({ ...own }, { marker: 'reserved', locks: 1 });
      assert.deepEqual({ ...inTransaction }, { marker: 'reserved', locks: 1 });
      assert.deepEqual({ ...other }, { marker: null, locks: 0 });
    });

    test('release of an idle connection gives it back to the pool as it is: the next call runs on its session', async () => {
      // Arrange: a pool of 1, so the next call gets the connection that went back.
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, 1);
      await using connection = await opened.source.reserve();
      const pid = await backendPid(connection);
      await connection.query(
        "SELECT set_config('zukhruf.marker', 'kept', false)",
        [],
      );

      // Act
      connection.release();

      // Assert
      const [row] = await opened.source.query(
        "SELECT pg_backend_pid() AS pid, current_setting('zukhruf.marker', true) AS marker",
        [],
      );
      assert.deepEqual({ ...row }, { pid, marker: 'kept' });
    });

    test('destroy ends the backend of the connection, and the server frees its session advisory lock', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, 2);
      await using connection = await opened.source.reserve();
      const pid = await backendPid(connection);
      await connection.query('SELECT pg_advisory_lock(42)', []);

      // Act
      connection.destroy();

      // Assert
      await waitFor(
        async () =>
          assert.deepEqual(await seen(opened.source, pid), {
            backends: 0,
            locks: 0,
          }),
        { signal: t.signal },
      );
    });

    test('release while a statement runs destroys the connection: its backend ends, the server frees its lock, and the call rejects with PostgresConnectionClosedError', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      // A pool of 3: the connection, one that holds lock 43, and the calls that look.
      await using opened = adapter.open(database, 3);
      await using blocker = await opened.source.reserve();
      await blocker.query('SELECT pg_advisory_lock(43)', []);
      await using connection = await opened.source.reserve();
      const pid = await backendPid(connection);
      await connection.query('SELECT pg_advisory_lock(42)', []);
      // It waits for lock 43 as long as the blocker holds it: its statement never ends by itself.
      const running = connection.query('SELECT pg_advisory_lock(43)', []);
      running.catch(() => {});
      await waitFor(
        async () => {
          const [row] = await opened.source.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
            [pid],
          );
          assert.equal(row?.['n'], 1);
        },
        { signal: t.signal },
      );

      // Act
      connection.release();

      // Assert
      await waitFor(
        async () =>
          assert.deepEqual(await seen(opened.source, pid), {
            backends: 0,
            locks: 0,
          }),
        { signal: t.signal },
      );
      await assert.rejects(running, PostgresConnectionClosedError);
    });

    test('release while a transaction is open destroys the connection: its backend ends, the server frees its lock, and the transaction rejects with PostgresConnectionClosedError', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, 2);
      await using connection = await opened.source.reserve();
      const pid = await backendPid(connection);
      const locked = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const transaction = connection.transaction(async (open) => {
        await open.query('SELECT pg_advisory_xact_lock(42)', []);
        locked.resolve();
        await held.promise;
      });
      transaction.catch(() => {});
      await untilAborted(locked.promise, t.signal);

      try {
        // Act
        connection.release();

        // Assert
        await waitFor(
          async () =>
            assert.deepEqual(await seen(opened.source, pid), {
              backends: 0,
              locks: 0,
            }),
          {
            signal: t.signal,
          },
        );
      } finally {
        held.resolve();
      }
      await assert.rejects(transaction, PostgresConnectionClosedError);
    });

    test('an abort while reserve waits for the only connection rejects with the reason, and the connection that comes later goes back to the pool', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, 1);
      await using holder = await opened.source.reserve();
      const controller = new AbortController();
      const reason = new Error('the caller left');
      const waiting = opened.source.reserve({ signal: controller.signal });

      // Act
      controller.abort(reason);

      // Assert
      await assert.rejects(waiting, (error) => error === reason);
      holder.release();
      const next = await untilAborted(
        opened.source.query('SELECT 1 AS one', []),
        t.signal,
      ).then((rows) => rows.map((row) => ({ ...row })));
      assert.deepEqual(next, [{ one: 1 }]);
    });

    test('a call after release or destroy rejects with PostgresConnectionClosedError and reaches no server: the next borrower of the connection sees no setting of it', async () => {
      // Arrange: a pool of 1, so the next call gets the connection that went back.
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, 1);
      await using destroyed = await opened.source.reserve();
      destroyed.destroy();
      await using released = await opened.source.reserve();
      released.release();
      const set = "SELECT set_config('zukhruf.marker', 'late', false)";

      // Act
      const calls = [released, destroyed].flatMap((connection) => [
        connection.query(set, []),
        connection.transaction(async (transaction) =>
          transaction.query(set, []),
        ),
      ]);

      // Assert
      for (const call of calls)
        await assert.rejects(call, PostgresConnectionClosedError);
      const [row] = await opened.source.query(
        "SELECT current_setting('zukhruf.marker', true) AS marker",
        [],
      );
      assert.deepEqual({ ...row }, { marker: null });
    });
  }),
);

test('ended of a NodePostgresQueryable connection aborts with PostgresConnectionClosedError when the server ends its backend, and a call after it rejects with that error', async (t) => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  await using owned = postgresPool({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 2,
  });
  const source = new NodePostgresQueryable(owned.pool);
  await using connection = await source.reserve();
  const pid = await backendPid(connection);
  const ended = once(connection.ended, 'abort', { signal: t.signal });

  // Act
  await source.query('SELECT pg_terminate_backend($1)', [pid]);

  // Assert
  await ended;
  assert.ok(connection.ended.reason instanceof PostgresConnectionClosedError);
  await assert.rejects(
    connection.query('SELECT 1 AS one', []),
    (error) => error === connection.ended.reason,
  );
});

test('after the server ends the backend of a PostgresJsQueryable connection, its first call rejects with PostgresConnectionClosedError, and ended aborts with that error', async (t) => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  await using sql = postgres({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 2,
  });
  const source = new PostgresJsQueryable(sql);
  await using connection = await source.reserve();
  const pid = await backendPid(connection);
  await source.query('SELECT pg_terminate_backend($1)', [pid]);
  await waitFor(
    async () => assert.equal((await seen(source, pid)).backends, 0),
    { signal: t.signal },
  );

  // Act
  const call = connection.query('SELECT 1 AS one', []);

  // Assert
  await assert.rejects(call, PostgresConnectionClosedError);
  assert.ok(connection.ended.aborted);
  await assert.rejects(call, (error) => error === connection.ended.reason);
});
