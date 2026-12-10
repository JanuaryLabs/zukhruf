import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { Socket, createServer } from 'node:net';
import { setImmediate } from 'node:timers/promises';

import postgres from 'postgres';

import { untilAborted } from '@zukhruf/async';
import { suite, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import {
  Postgres,
  type PostgresDatabase,
  postgresPool,
} from '@zukhruf/testing/postgres';

import {
  NodePostgresQueryable,
  PostgresAuthenticationFailedError,
  PostgresColumnNotFoundError,
  PostgresConnectionClosedError,
  PostgresDatabaseAccessDeniedError,
  PostgresDatabaseAlreadyExistsError,
  PostgresDatabaseDoesNotExistError,
  PostgresError,
  PostgresForeignKeyConstraintViolationError,
  PostgresInvalidInputValueError,
  PostgresJsQueryable,
  PostgresLengthMismatchError,
  PostgresNullConstraintViolationError,
  type PostgresQueryable,
  PostgresRestrictViolationError,
  PostgresTableDoesNotExistError,
  PostgresTooManyConnectionsError,
  PostgresTransactionWriteConflictError,
  PostgresUniqueConstraintViolationError,
  PostgresValueOutOfRangeError,
  mapDriverError,
} from './index.ts';

interface Connection {
  readonly host: string;
  readonly port: number;
}

interface Opened extends AsyncDisposable {
  readonly queryable: PostgresQueryable;
}

/** Each adapter over its driver, to `database` through `at`, with at most `max` connections. */
const adapters = [
  {
    name: 'PostgresJsQueryable',
    open: (database: PostgresDatabase, at: Connection, max: number): Opened => {
      const sql = postgres({
        host: at.host,
        port: at.port,
        user: database.user,
        password: database.password,
        database: database.database,
        max,
      });
      return {
        queryable: new PostgresJsQueryable(sql),
        [Symbol.asyncDispose]: () => sql.end(),
      };
    },
  },
  {
    name: 'NodePostgresQueryable',
    open: (database: PostgresDatabase, at: Connection, max: number): Opened => {
      const owned = postgresPool({
        host: at.host,
        port: at.port,
        user: database.user,
        password: database.password,
        database: database.database,
        max,
      });
      return {
        queryable: new NodePostgresQueryable(owned.pool),
        [Symbol.asyncDispose]: () => owned[Symbol.asyncDispose](),
      };
    },
  },
];

const raise = (sqlState: string) =>
  `DO $$ BEGIN RAISE EXCEPTION 'raised' USING ERRCODE = '${sqlState}'; END $$`;

void suite.each(adapters, (adapter) =>
  suite(adapter.name, () => {
    test('a query sends its positional parameters and gives the rows', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);

      // Act
      const rows = await opened.queryable.query(
        'SELECT $1::int AS n, $2::text AS t, $3::bool AS b, $4::bytea AS bytes',
        [41, 'forty-one', true, Uint8Array.of(1, 2)],
      );

      // Assert
      assert.deepEqual(
        rows.map((row) => ({ ...row })),
        [
          {
            n: 41,
            t: 'forty-one',
            b: true,
            bytes: Buffer.from([1, 2]),
          },
        ],
      );
    });

    test('an array goes as a Postgres array: a float8[] keeps NaN, and a text[] keeps a comma, a quote and a null', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);

      // Act
      const rows = await opened.queryable.query(
        'SELECT $1::float8[] AS scores, $2::text[] AS terms',
        [
          [0.5, Number.NaN, -1e-300],
          ['a,b', 'say "hi" \\ there', null],
        ],
      );

      // Assert
      assert.deepEqual(
        rows.map((row) => ({ ...row })),
        [
          {
            scores: [0.5, Number.NaN, -1e-300],
            terms: ['a,b', 'say "hi" \\ there', null],
          },
        ],
      );
    });

    test('a transaction commits when its work resolves', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);
      const { queryable } = opened;
      await queryable.query('CREATE TABLE messages (id int)', []);

      // Act
      await queryable.transaction(async (transaction) => {
        await transaction.query('INSERT INTO messages (id) VALUES ($1)', [1]);
        await transaction.query('INSERT INTO messages (id) VALUES ($1)', [2]);
      });

      // Assert
      const rows = await queryable.query(
        'SELECT id FROM messages ORDER BY id',
        [],
      );
      assert.deepEqual(
        rows.map((row) => row['id']),
        [1, 2],
      );
    });

    test('a transaction rolls back when its work throws, and rejects with that error', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);
      const { queryable } = opened;
      await queryable.query('CREATE TABLE messages (id int)', []);
      const failure = new Error('the work failed');

      // Act
      const outcome = queryable.transaction(async (transaction) => {
        await transaction.query('INSERT INTO messages (id) VALUES ($1)', [1]);
        throw failure;
      });

      // Assert
      await assert.rejects(outcome, (error) => error === failure);
      assert.deepEqual(
        [...(await queryable.query('SELECT id FROM messages', []))],
        [],
      );
    });

    test('a transaction runs at the isolation level that it asks for', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);
      const levels: unknown[] = [];

      // Act
      await opened.queryable.transaction(
        async (transaction) => {
          const [row] = await transaction.query(
            'SHOW transaction_isolation',
            [],
          );
          levels.push(row?.['transaction_isolation']);
        },
        { isolationLevel: 'serializable' },
      );

      // Assert
      assert.deepEqual(levels, ['serializable']);
    });

    test('a nested transaction joins the outer one, and rolls back with it', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);
      const { queryable } = opened;
      await queryable.query('CREATE TABLE messages (id int)', []);
      const insert = 'INSERT INTO messages (id) VALUES ($1)';
      const current = 'SELECT pg_current_xact_id()::text AS id';
      const failure = new Error('the outer work failed');
      const ids: unknown[] = [];

      // Act
      const outcome = queryable.transaction(async (outer) => {
        await outer.query(insert, [1]);
        ids.push((await outer.query(current, []))[0]?.['id']);
        await outer.transaction(async (nested) => {
          await nested.query(insert, [2]);
          ids.push((await nested.query(current, []))[0]?.['id']);
        });
        throw failure;
      });

      // Assert
      await assert.rejects(outcome, (error) => error === failure);
      assert.equal(ids.length, 2);
      assert.equal(ids[1], ids[0]);
      assert.deepEqual(
        [...(await queryable.query('SELECT id FROM messages', []))],
        [],
      );
    });

    test('a nested transaction that asks for an isolation level rejects with a TypeError', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);

      // Act
      const outcome = opened.queryable.transaction(async (outer) => {
        await outer.transaction(async () => {}, {
          isolationLevel: 'serializable',
        });
      });

      // Assert
      await assert.rejects(outcome, TypeError);
    });

    test('an abort of a running query rejects with the reason and cancels it on the server', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);
      await using observer = adapter.open(database, database, 1);
      const marker = `marker_${randomBytes(4).toHex()}`;
      const running = `SELECT count(*)::int AS running FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()`;
      const controller = new AbortController();
      const reason = new Error('the caller left');

      // Act
      const outcome = opened.queryable.query(
        `SELECT pg_sleep(60) /* ${marker} */`,
        [],
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      for (;;) {
        const [row] = await observer.queryable.query(running, [`%${marker}%`]);
        if (row?.['running'] === 1) break;
      }
      controller.abort(reason);

      // Assert
      await assert.rejects(outcome, (error) => error === reason);
      // pg_sleep(60) ends only when the server cancels it.
      for (;;) {
        t.signal.throwIfAborted();
        const [row] = await observer.queryable.query(running, [`%${marker}%`]);
        if (row?.['running'] === 0) break;
      }
    });

    test('a socket that the network resets under a query rejects with PostgresConnectionClosedError', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      const sockets = new Set<Socket>();
      await using proxy = createServer((client) => {
        const upstream = new Socket().connect(database.port, database.host);
        sockets.add(client);
        client.on('error', () => {});
        upstream.on('error', () => {});
        client.on('close', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
        client.pipe(upstream).pipe(client);
      }).listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const address = proxy.address();
      assert.ok(address !== null && typeof address === 'object');
      const { port } = address;
      await using opened = adapter.open(
        database,
        { host: '127.0.0.1', port },
        1,
      );
      await using observer = adapter.open(database, database, 1);
      const marker = `marker_${randomBytes(4).toHex()}`;

      try {
        // Act
        const outcome = opened.queryable.query(
          `SELECT pg_sleep(60) /* ${marker} */`,
          [],
        );
        outcome.catch(() => {});
        for (;;) {
          const [row] = await observer.queryable.query(
            `SELECT count(*)::int AS running FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()`,
            [`%${marker}%`],
          );
          if (row?.['running'] === 1) break;
        }
        for (const socket of sockets) socket.resetAndDestroy();

        // Assert
        await assert.rejects(outcome, PostgresConnectionClosedError);
      } finally {
        await observer.queryable.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()',
          [`%${marker}%`],
        );
      }
    });

    void test.each(
      [
        {
          Kind: PostgresLengthMismatchError,
          sqlState: '22001',
          sql: "CREATE TEMP TABLE t (v varchar(2)); INSERT INTO t VALUES ('abc')",
        },
        {
          Kind: PostgresValueOutOfRangeError,
          sqlState: '22003',
          sql: 'SELECT 40000::smallint AS small',
        },
        {
          Kind: PostgresInvalidInputValueError,
          sqlState: '22P02',
          sql: "SELECT 'x'::int AS n",
        },
        {
          Kind: PostgresUniqueConstraintViolationError,
          sqlState: '23505',
          sql: 'CREATE TEMP TABLE t (id int PRIMARY KEY); INSERT INTO t VALUES (1), (1)',
        },
        {
          Kind: PostgresNullConstraintViolationError,
          sqlState: '23502',
          sql: 'CREATE TEMP TABLE t (v int NOT NULL); INSERT INTO t VALUES (NULL)',
        },
        {
          Kind: PostgresForeignKeyConstraintViolationError,
          sqlState: '23503',
          sql: 'CREATE TEMP TABLE p (id int PRIMARY KEY); CREATE TEMP TABLE c (p int REFERENCES p); INSERT INTO c VALUES (1)',
        },
        {
          Kind: PostgresRestrictViolationError,
          sqlState: '23001',
          sql: 'CREATE TEMP TABLE p (id int PRIMARY KEY); CREATE TEMP TABLE c (p int REFERENCES p ON DELETE RESTRICT); INSERT INTO p VALUES (1); INSERT INTO c VALUES (1); DELETE FROM p',
        },
        {
          Kind: PostgresDatabaseDoesNotExistError,
          sqlState: '3D000',
          sql: raise('3D000'),
        },
        {
          Kind: PostgresDatabaseAccessDeniedError,
          sqlState: '28000',
          sql: raise('28000'),
        },
        {
          Kind: PostgresAuthenticationFailedError,
          sqlState: '28P01',
          sql: raise('28P01'),
        },
        {
          Kind: PostgresTransactionWriteConflictError,
          sqlState: '40001',
          sql: raise('40001'),
        },
        {
          Kind: PostgresTransactionWriteConflictError,
          sqlState: '40P01',
          sql: raise('40P01'),
        },
        {
          Kind: PostgresTableDoesNotExistError,
          sqlState: '42P01',
          sql: 'SELECT * FROM missing_table',
        },
        {
          Kind: PostgresColumnNotFoundError,
          sqlState: '42703',
          sql: 'SELECT missing_column FROM pg_class',
        },
        {
          Kind: PostgresDatabaseAlreadyExistsError,
          sqlState: '42P04',
          sql: raise('42P04'),
        },
        {
          Kind: PostgresTooManyConnectionsError,
          sqlState: '53300',
          sql: raise('53300'),
        },
        {
          Kind: PostgresError,
          sqlState: 'P0001',
          sql: "DO $$ BEGIN RAISE EXCEPTION 'a message of the host'; END $$",
        },
      ],
      ({ Kind, sqlState, sql }) =>
        test(`SQLSTATE ${sqlState} rejects with ${Kind.name}`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = adapter.open(database, database, 2);

          // Act
          const outcome = opened.queryable.query(sql, []);

          // Assert
          await assert.rejects(outcome, (error) => {
            assert.ok(error instanceof Kind);
            assert.equal(error.name, Kind.name);
            assert.equal(error.sqlState, sqlState);
            return true;
          });
        }),
    );

    void test.each(
      [
        { sqlState: '40P01', isTransient: true },
        { sqlState: '55P03', isTransient: true },
        { sqlState: '42P01', isTransient: false },
      ],
      ({ sqlState, isTransient }) =>
        test(`SQLSTATE ${sqlState} is ${isTransient ? '' : 'not '}transient`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = adapter.open(database, database, 2);

          // Act
          const outcome = opened.queryable.query(raise(sqlState), []);

          // Assert
          await assert.rejects(
            outcome,
            (error) =>
              error instanceof PostgresError &&
              error.isTransient === isTransient,
          );
        }),
    );

    test('a login with a wrong password rejects with PostgresAuthenticationFailedError', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(
        { ...database, password: 'not-the-password' },
        database,
        1,
      );

      // Act
      const outcome = opened.queryable.query('SELECT 1 AS one', []);

      // Assert
      await assert.rejects(outcome, PostgresAuthenticationFailedError);
    });
  }),
);

/** Each driver as a host's own adapter calls it, with no adapter of the package between. */
const drivers = [
  {
    name: 'postgres.js',
    query: async (database: PostgresDatabase, sql: string) => {
      await using client = postgres({
        host: database.host,
        port: database.port,
        user: database.user,
        password: database.password,
        database: database.database,
        max: 1,
      });
      return await client.unsafe(sql);
    },
  },
  {
    name: 'pg',
    query: async (database: PostgresDatabase, sql: string) => {
      await using owned = postgresPool({
        host: database.host,
        port: database.port,
        user: database.user,
        password: database.password,
        database: database.database,
        max: 1,
      });
      return (await owned.pool.query(sql)).rows;
    },
  },
];

void test.each(drivers, (driver) =>
  test(`mapDriverError gives the class of the SQLSTATE of an error that ${driver.name} threw, with that error as its cause`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    const thrown = await driver
      .query(database, 'SELECT * FROM missing_table')
      .then(
        () => assert.fail('the query of a missing table resolved'),
        (error: unknown) => error,
      );

    // Act
    const mapped = mapDriverError(thrown);

    // Assert
    assert.ok(mapped instanceof PostgresTableDoesNotExistError);
    assert.equal(mapped.sqlState, '42P01');
    assert.equal(mapped.cause, thrown);
  }),
);

test("a query after postgres.js's end rejects with PostgresConnectionClosedError of CONNECTION_ENDED", async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const sql = postgres({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 1,
  });
  const queryable = new PostgresJsQueryable(sql);
  await queryable.query('SELECT 1 AS one', []);
  await sql.end();

  // Act
  const outcome = queryable.query('SELECT 1 AS one', []);

  // Assert
  await assert.rejects(outcome, (error) => {
    assert.ok(error instanceof PostgresConnectionClosedError);
    assert.ok(
      typeof error.cause === 'object' &&
        error.cause !== null &&
        'code' in error.cause,
    );
    assert.equal(error.cause.code, 'CONNECTION_ENDED');
    return true;
  });
});

test("a query that postgres.js's end destroys when its timeout runs out rejects with PostgresConnectionClosedError of CONNECTION_DESTROYED", async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const sql = postgres({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 1,
  });
  const queryable = new PostgresJsQueryable(sql);
  await using observer = postgresPool({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 1,
  });
  const marker = `marker_${randomBytes(4).toHex()}`;
  const outcome = queryable.query(`SELECT pg_sleep(60) /* ${marker} */`, []);
  outcome.catch(() => {});
  for (;;) {
    const { rows } = await observer.pool.query<{ running: number }>(
      `SELECT count(*)::int AS running FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()`,
      [`%${marker}%`],
    );
    if (rows[0]?.running === 1) break;
  }

  try {
    // Act
    await sql.end({ timeout: 0.1 });

    // Assert
    await assert.rejects(outcome, (error) => {
      assert.ok(error instanceof PostgresConnectionClosedError);
      assert.ok(
        typeof error.cause === 'object' &&
          error.cause !== null &&
          'code' in error.cause,
      );
      assert.equal(error.cause.code, 'CONNECTION_DESTROYED');
      return true;
    });
  } finally {
    await observer.pool.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()',
      [`%${marker}%`],
    );
  }
});

test('a call of NodePostgresQueryable with a signal that already aborted rejects with its reason and opens no connection', async () => {
  // Arrange: a server that counts the connections it takes.
  const sockets: Socket[] = [];
  await using server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  await using owned = postgresPool({
    host: '127.0.0.1',
    port: address.port,
    user: 'host',
    password: 'secret',
    database: 'app',
    max: 1,
  });
  const queryable = new NodePostgresQueryable(owned.pool);
  const reason = new Error('the caller left');

  // Act
  const outcome = queryable.query('SELECT 1 AS one', [], {
    signal: AbortSignal.abort(reason),
  });

  // Assert: pg-pool counts a client from the moment a connect starts.
  await assert.rejects(outcome, (error) => error === reason);
  assert.equal(owned.pool.totalCount, 0);
});

test('a connect of NodePostgresQueryable that fails after an abort rejected the call reaches nobody', async (t) => {
  // Arrange: a server that takes the connection and never answers the startup.
  const sockets: Socket[] = [];
  await using server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  await using owned = postgresPool({
    host: '127.0.0.1',
    port: address.port,
    user: 'host',
    password: 'secret',
    database: 'app',
    max: 1,
  });
  const queryable = new NodePostgresQueryable(owned.pool);
  const controller = new AbortController();
  const reason = new Error('the caller left');
  const outcome = queryable.query('SELECT 1 AS one', [], {
    signal: controller.signal,
  });
  await waitFor(() => assert.equal(sockets.length, 1), { signal: t.signal });
  controller.abort(reason);
  await assert.rejects(outcome, (error) => error === reason);
  const unhandled: unknown[] = [];
  const keep = (rejection: unknown) => unhandled.push(rejection);
  process.on('unhandledRejection', keep);

  try {
    // Act: the server ends the connection before the startup ends.
    for (const socket of sockets) socket.destroy();

    // Assert
    await waitFor(() => assert.equal(owned.pool.totalCount, 0), {
      signal: t.signal,
    });
    await setImmediate();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', keep);
  }
});

void test.each(
  [
    {
      name: 'query',
      call: (queryable: PostgresQueryable) =>
        queryable.query('SELECT 1 AS one', []),
    },
    {
      name: 'transaction',
      call: (queryable: PostgresQueryable) =>
        queryable.transaction(async () => {}),
    },
  ],
  (scenario) =>
    test(`a ${scenario.name} of NodePostgresQueryable after the host ended its pool rejects with PostgresConnectionClosedError whose cause is pg's error`, async () => {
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
        max: 1,
      });
      const queryable = new NodePostgresQueryable(owned.pool);
      await queryable.query('SELECT 1 AS one', []);
      await owned.pool.end();

      // Act
      const outcome = scenario.call(queryable);

      // Assert
      await assert.rejects(outcome, (error) => {
        assert.ok(error instanceof PostgresConnectionClosedError);
        assert.ok(Error.isError(error.cause));
        assert.equal(
          error.cause.message,
          'Cannot use a pool after calling end on the pool',
        );
        return true;
      });
    }),
);

test('a cancel of NodePostgresQueryable that cannot connect after an abort reaches nobody', async (t) => {
  // Arrange: a proxy to Postgres that ends each connection it takes once the query runs.
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  let refusing = false;
  const refused: Socket[] = [];
  await using proxy = createServer((client) => {
    client.on('error', () => {});
    if (refusing) {
      refused.push(client);
      client.destroy();
      return;
    }
    const upstream = new Socket().connect(database.port, database.host);
    upstream.on('error', () => {});
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.pipe(upstream).pipe(client);
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  assert.ok(address !== null && typeof address === 'object');
  await using owned = postgresPool({
    host: '127.0.0.1',
    port: address.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 2,
  });
  await using observer = postgresPool({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 1,
  });
  const queryable = new NodePostgresQueryable(owned.pool);
  const marker = `marker_${randomBytes(4).toHex()}`;
  const controller = new AbortController();
  const reason = new Error('the caller left');
  const outcome = queryable.query(`SELECT pg_sleep(60) /* ${marker} */`, [], {
    signal: controller.signal,
  });
  outcome.catch(() => {});
  await waitFor(
    async () => {
      const { rows } = await observer.pool.query<{ running: number }>(
        `SELECT count(*)::int AS running FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()`,
        [`%${marker}%`],
      );
      assert.equal(rows[0]?.running, 1);
    },
    { signal: t.signal },
  );
  refusing = true;
  const unhandled: unknown[] = [];
  const keep = (rejection: unknown) => unhandled.push(rejection);
  process.on('unhandledRejection', keep);

  try {
    // Act
    controller.abort(reason);

    // Assert: the cancel's connect failed, and the statement runs on.
    await assert.rejects(outcome, (error) => error === reason);
    await waitFor(
      () => {
        assert.equal(refused.length, 1);
        assert.equal(owned.pool.totalCount, 1);
      },
      { signal: t.signal },
    );
    await setImmediate();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', keep);
    // A cancel, not a terminate: the socket of a terminated backend ends
    // after its client went back to the pool, and pg-pool emits that as an
    // 'error' of the pool.
    await observer.pool.query(
      'SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()',
      [`%${marker}%`],
    );
    await waitFor(
      () => assert.equal(owned.pool.totalCount, owned.pool.idleCount),
      { signal: t.signal },
    );
  }
});

test("a late connect of NodePostgresQueryable whose client the host's pool destroyed before the give-back reaches nobody", async (t) => {
  // Arrange: a proxy to Postgres that holds the adapter's read of its backend's process id.
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const held = Promise.withResolvers<void>();
  await using proxy = createServer((client) => {
    const upstream = new Socket().connect(database.port, database.host);
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    upstream.pipe(client);
    client.on('data', (chunk: Buffer) => {
      if (chunk.includes('pg_backend_pid')) held.resolve();
      else upstream.write(chunk);
    });
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  assert.ok(address !== null && typeof address === 'object');
  await using owned = postgresPool({
    host: '127.0.0.1',
    port: address.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 1,
  });
  const queryable = new NodePostgresQueryable(owned.pool);
  const controller = new AbortController();
  const reason = new Error('the caller left');
  const outcome = queryable.query('SELECT 1 AS one', [], {
    signal: controller.signal,
  });
  await untilAborted(held.promise, t.signal);
  controller.abort(reason);
  await assert.rejects(outcome, (error) => error === reason);
  const unhandled: unknown[] = [];
  const keep = (rejection: unknown) => unhandled.push(rejection);
  process.on('unhandledRejection', keep);

  try {
    // Act: the disposal of the pool releases the client that the late connect holds, and ends it.
    const disposal = Promise.try(() => owned[Symbol.asyncDispose]());

    // Assert: the disposal reports the client that was still checked out.
    await assert.rejects(disposal);
    await setImmediate();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', keep);
  }
});

test("a statement of NodePostgresQueryable whose client the host's pool destroyed while it ran reaches nobody when it ends", async (t) => {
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
    max: 1,
  });
  await using observer = postgresPool({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 1,
  });
  const queryable = new NodePostgresQueryable(owned.pool);
  const marker = `marker_${randomBytes(4).toHex()}`;
  const outcome = queryable.query(`SELECT pg_sleep(60) /* ${marker} */`, []);
  outcome.catch(() => {});
  await waitFor(
    async () => {
      const { rows } = await observer.pool.query<{ running: number }>(
        `SELECT count(*)::int AS running FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()`,
        [`%${marker}%`],
      );
      assert.equal(rows[0]?.running, 1);
    },
    { signal: t.signal },
  );
  const unhandled: unknown[] = [];
  const keep = (rejection: unknown) => unhandled.push(rejection);
  process.on('unhandledRejection', keep);

  try {
    // Act: the disposal of the pool releases the client that the statement holds, and the server ends the statement.
    const disposal = Promise.try(() => owned[Symbol.asyncDispose]());
    const terminated = observer.pool.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()',
      [`%${marker}%`],
    );

    // Assert: the disposal reports the client that was still checked out.
    await assert.rejects(disposal);
    await terminated;
    await assert.rejects(outcome);
    await setImmediate();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', keep);
  }
});
