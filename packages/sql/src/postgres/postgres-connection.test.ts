import assert from 'node:assert/strict';
import { once } from 'node:events';

import postgres from 'postgres';

import { Latch, untilAborted } from '@zukhruf/async';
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
        source: new NodePostgresQueryable(owned.pool, globalThis),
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

/**
 * Waits until a pool of 3, whose blocker holds one client, has the two others
 * back. A cancel or an end of a backend gives its client back only after its
 * answer, and another session can see the backend end before that. A host
 * meets the same: on pg, the client of a `pg_terminate_backend` is still out
 * after `destroy()` (#9384), and so is that of a cancel (#7969). Their fix
 * removes this wait.
 */
async function othersBack(
  source: PostgresDataSource,
  signal: AbortSignal,
): Promise<void> {
  const lent = await Promise.all([
    source.reserve({ signal }),
    source.reserve({ signal }),
  ]);
  for (const connection of lent) connection.release();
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

    void test.each(
      [
        {
          runs: 'a statement',
          run: (connection: PostgresQueryable, text: string) =>
            connection.query(text, []),
        },
        {
          runs: 'a statement of a transaction',
          run: (connection: PostgresQueryable, text: string) =>
            connection.transaction((open) => open.query(text, [])),
        },
      ],
      ({ runs, run }) =>
        test(`release while ${runs} runs destroys the connection: its backend ends, the server frees its lock, the call rejects with PostgresConnectionClosedError, and \`ended\` does not abort`, async (t) => {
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
          const running = run(connection, 'SELECT pg_advisory_xact_lock(43)');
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
          assert.equal(connection.ended.aborted, false);
          await othersBack(opened.source, t.signal);
        }),
    );

    test('release while a transaction is open destroys the connection: its backend ends, the server frees its lock, and the transaction rejects with PostgresConnectionClosedError', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, 2);
      await using connection = await opened.source.reserve();
      const pid = await backendPid(connection);
      const locked = new Latch();
      const held = new Latch();
      const transaction = connection.transaction(async (open) => {
        await open.query('SELECT pg_advisory_xact_lock(42)', []);
        locked.open();
        await held.wait();
      });
      transaction.catch(() => {});
      await untilAborted(locked.wait(), t.signal);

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
        held.open();
      }
      await assert.rejects(transaction, PostgresConnectionClosedError);
    });

    test('destroy after an abort of a transaction, whose statement still runs, rejects the transaction with the reason of the abort', async (t) => {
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
      const controller = new AbortController();
      const reason = new Error('the caller left');
      // A cancel does not end the statement, so the ROLLBACK waits for it.
      const transaction = connection.transaction(
        (open) =>
          open.query(
            'DO $$ BEGIN LOOP BEGIN PERFORM pg_advisory_xact_lock(43); EXIT; EXCEPTION WHEN query_canceled THEN NULL; END; END LOOP; END $$',
            [],
          ),
        { signal: controller.signal },
      );
      transaction.catch(() => {});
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
      controller.abort(reason);
      connection.destroy();

      // Assert
      await assert.rejects(transaction, (error) => error === reason);
      await blocker.query('SELECT pg_advisory_unlock(43)', []);
      await waitFor(
        async () => assert.equal((await seen(opened.source, pid)).backends, 0),
        { signal: t.signal },
      );
      await othersBack(opened.source, t.signal);
    });

    void test.each(
      [
        {
          waiting: 'whose work waits for something else than a statement',
          text: 'SELECT 1',
          work: () => new Latch().wait(),
          abort: () => {},
        },
        {
          waiting: 'whose ROLLBACK waits for a statement that the work left',
          text: 'SELECT 1',
          work: async (open: PostgresQueryable) => {
            void open.query('SELECT pg_advisory_xact_lock(43)', []);
            throw new Error('out of stock');
          },
          abort: () => {},
        },
        {
          waiting: 'whose COMMIT Postgres has not answered',
          text: 'INSERT INTO held VALUES (1)',
          work: async () => {},
          abort: () => {},
        },
        {
          waiting: 'whose COMMIT Postgres has not answered, after an abort',
          text: 'INSERT INTO held VALUES (1)',
          work: async () => {},
          abort: (controller: AbortController) => {
            controller.abort(new Error('the caller left'));
          },
        },
      ],
      ({ waiting, text, work, abort }) =>
        test(`destroy during a transaction ${waiting} rejects the transaction with PostgresConnectionClosedError of the borrower`, async (t) => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          // A pool of 3: the connection, one that holds lock 43, and the calls that look.
          await using opened = adapter.open(database, 3);
          await using blocker = await opened.source.reserve();
          await blocker.query('SELECT pg_advisory_lock(43)', []);
          await blocker.query(
            `CREATE TABLE held (id int);
             CREATE FUNCTION wait_for_lock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(43); RETURN NULL; END $$;
             CREATE CONSTRAINT TRIGGER at_commit AFTER INSERT ON held DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wait_for_lock()`,
            [],
          );
          await using connection = await opened.source.reserve();
          const pid = await backendPid(connection);
          const controller = new AbortController();
          const transaction = connection.transaction(
            async (open) => {
              await open.query(text, []);
              await work(open);
            },
            { signal: controller.signal },
          );
          transaction.catch(() => {});
          await waitFor(
            async () => {
              const [row] = await opened.source.query(
                "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND (state = 'idle in transaction' AND query LIKE '%SELECT 1' OR wait_event_type = 'Lock')",
                [pid],
              );
              assert.equal(row?.['n'], 1);
            },
            { signal: t.signal },
          );

          abort(controller);

          // Act
          connection.destroy();

          // Assert
          await assert.rejects(untilAborted(transaction, t.signal), {
            name: 'PostgresConnectionClosedError',
            message: 'The borrower destroyed the connection.',
          });
          await blocker.query('SELECT pg_advisory_unlock(43)', []);
          await waitFor(
            async () =>
              assert.equal((await seen(opened.source, pid)).backends, 0),
            { signal: t.signal },
          );
          await othersBack(opened.source, t.signal);
        }),
    );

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
  const source = new NodePostgresQueryable(owned.pool, globalThis);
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
