import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  type AddressInfo,
  type Server,
  Socket,
  connect,
  createServer,
} from 'node:net';
import { setImmediate } from 'node:timers/promises';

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
import {
  PostgresJsQueryable,
  PostgresJsReservedQueryable,
} from '../postgres-js/index.ts';
import {
  PostgresAuthenticationFailedError,
  PostgresColumnNotFoundError,
  PostgresConnectionClosedError,
  type PostgresDataSource,
  PostgresDatabaseAccessDeniedError,
  PostgresDatabaseAlreadyExistsError,
  PostgresDatabaseDoesNotExistError,
  PostgresError,
  PostgresForeignKeyConstraintViolationError,
  PostgresInvalidInputValueError,
  PostgresLengthMismatchError,
  PostgresNullConstraintViolationError,
  type PostgresQueryable,
  PostgresRestrictViolationError,
  PostgresTableDoesNotExistError,
  PostgresTooManyConnectionsError,
  PostgresTransactionAlreadyClosedError,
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

interface Lending extends Opened {
  readonly queryable: PostgresDataSource;
}

/** Each adapter over its driver, to `database` through `at`, with at most `max` connections. */
const adapters = [
  {
    name: 'PostgresJsQueryable',
    open: (
      database: PostgresDatabase,
      at: Connection,
      max: number,
    ): Lending => {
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
    open: (
      database: PostgresDatabase,
      at: Connection,
      max: number,
    ): Lending => {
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
] as const;

/** The address of a server that listens on a TCP port. */
function boundAddress(server: Server): AddressInfo {
  const address = server.address();
  if (typeof address !== 'object' || address === null)
    throw new TypeError('The server listens on no port');
  return address;
}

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

    test('a transaction gives the value of its work once it commits, and a nested transaction gives the value of its own work', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);
      const { queryable } = opened;
      await queryable.query('CREATE TABLE messages (id int)', []);

      // Act
      const value = await queryable.transaction(async (outer) => {
        await outer.query('INSERT INTO messages (id) VALUES ($1)', [1]);
        const nested = await outer.transaction(async (inner) =>
          inner.query('SELECT count(*)::int AS n FROM messages', []),
        );
        return { nested: nested.map((row) => row['n']) };
      });

      // Assert
      assert.deepEqual(value, { nested: [1] });
      const rows = await queryable.query('SELECT id FROM messages', []);
      assert.deepEqual(
        rows.map((row) => row['id']),
        [1],
      );
    });

    test('a transaction gives the array that its work gave as it is, with a pending promise in it', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);
      const given = [Promise.resolve('later')];

      // Act
      const value = await opened.queryable.transaction(async () => given);

      // Assert
      assert.equal(value, given);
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

    test('a statement of a transaction with a signal that already aborted rejects with its reason, and the server never runs it', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = adapter.open(database, database, 2);
      const { queryable } = opened;
      await queryable.query('CREATE TABLE messages (id int)', []);
      const reason = new Error('the caller left');
      const outcomes: unknown[] = [];

      // Act: the work catches the rejection, so the transaction commits.
      await queryable.transaction(async (transaction) => {
        try {
          await transaction.query(
            'INSERT INTO messages (id) VALUES ($1)',
            [1],
            { signal: AbortSignal.abort(reason) },
          );
        } catch (error) {
          outcomes.push(error);
        }
      });

      // Assert
      assert.deepEqual(outcomes, [reason]);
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
        client.on('close', () => {
          upstream.destroy();
        });
        upstream.on('close', () => {
          client.destroy();
        });
        client.pipe(upstream).pipe(client);
      }).listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const address = boundAddress(proxy);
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

    test('a statement that runs again on a warm connection waits for no Describe', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      const wire = new Wire();
      await using proxy = createServer((client) =>
        wire.relay(client, database),
      ).listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const address = boundAddress(proxy);
      await using opened = adapter.open(
        database,
        { host: '127.0.0.1', port: address.port },
        1,
      );
      const statement = 'SELECT $1::int AS n';
      await opened.queryable.query(statement, [1]);
      const cold = wire.waits();

      // Act
      await opened.queryable.query(statement, [2]);

      // Assert
      assert.deepEqual(wire.waits(), cold);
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
      const { rows }: { rows: unknown[] } = await owned.pool.query(sql);
      return rows;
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
    // postgres.js derives this error from its Error with Object.create.
    assert.equal(Reflect.get(Object(error.cause), 'code'), 'CONNECTION_ENDED');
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
      // postgres.js derives this error from its Error with Object.create.
      assert.equal(
        Reflect.get(Object(error.cause), 'code'),
        'CONNECTION_DESTROYED',
      );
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
  const address = boundAddress(server);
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

test('a statement of a NodePostgresQueryable transaction with a signal that already aborted borrows no other client', async () => {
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
  const queryable = new NodePostgresQueryable(owned.pool);
  const reason = new Error('the caller left');
  const clients: number[] = [];

  // Act
  await queryable.transaction(async (transaction) => {
    await assert.rejects(
      transaction.query('SELECT 1 AS one', [], {
        signal: AbortSignal.abort(reason),
      }),
      (error) => error === reason,
    );
    clients.push(owned.pool.totalCount);
  });

  // Assert: pg-pool counts a client from the moment a connect starts.
  assert.deepEqual(clients, [1]);
});

test('a connect of NodePostgresQueryable that fails after an abort rejected the call reaches nobody', async (t) => {
  // Arrange: a server that takes the connection and never answers the startup.
  const sockets: Socket[] = [];
  await using server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = boundAddress(server);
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
  const keep = (rejection: unknown) => {
    unhandled.push(rejection);
  };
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
    client.on('close', () => {
      upstream.destroy();
    });
    upstream.on('close', () => {
      client.destroy();
    });
    client.pipe(upstream).pipe(client);
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = boundAddress(proxy);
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
  const keep = (rejection: unknown) => {
    unhandled.push(rejection);
  };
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
  const held = new Latch();
  await using proxy = createServer((client) => {
    const upstream = new Socket().connect(database.port, database.host);
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.on('close', () => {
      upstream.destroy();
    });
    upstream.on('close', () => {
      client.destroy();
    });
    upstream.pipe(client);
    client.on('data', (chunk: Buffer) => {
      if (chunk.includes('pg_backend_pid')) held.open();
      else upstream.write(chunk);
    });
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = boundAddress(proxy);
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
  await untilAborted(held.wait(), t.signal);
  controller.abort(reason);
  await assert.rejects(outcome, (error) => error === reason);
  const unhandled: unknown[] = [];
  const keep = (rejection: unknown) => {
    unhandled.push(rejection);
  };
  process.on('unhandledRejection', keep);

  try {
    // Act: the disposal of the pool releases the client that the late connect holds, and ends it.
    const disposal = Promise.try(() => owned[Symbol.asyncDispose]());

    // Assert: the disposal reports the client that was still checked out.
    await assert.rejects(disposal, /destroyed 1 client .* still checked out/);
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
  const keep = (rejection: unknown) => {
    unhandled.push(rejection);
  };
  process.on('unhandledRejection', keep);

  try {
    // Act: the disposal of the pool releases the client that the statement holds, and the server ends the statement.
    const disposal = Promise.try(() => owned[Symbol.asyncDispose]());
    const terminated = observer.pool.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()',
      [`%${marker}%`],
    );

    // Assert: the disposal reports the client that was still checked out.
    await assert.rejects(disposal, /destroyed 1 client .* still checked out/);
    await terminated;
    await assert.rejects(outcome, { name: 'Error' });
    await setImmediate();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', keep);
  }
});

/** A postgres.js pool to `database` through `at`, with at most `max` connections. */
function postgresJs(
  database: PostgresDatabase,
  at: Connection,
  max: number,
): postgres.Sql {
  return postgres({
    host: at.host,
    port: at.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max,
  });
}

test('PostgresJsQueryable runs a statement again on a warm connection as the statement that it prepared, with no Parse', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const wire = new Wire();
  await using proxy = createServer((client) =>
    wire.relay(client, database),
  ).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = boundAddress(proxy);
  await using sql = postgresJs(
    database,
    { host: '127.0.0.1', port: address.port },
    1,
  );
  const queryable = new PostgresJsQueryable(sql);
  const statement = 'SELECT $1::int AS n';
  await queryable.query(statement, [1]);
  const cold = wire.parses();

  // Act
  await queryable.query(statement, [2]);

  // Assert
  assert.deepEqual(wire.parses(), cold);
});

interface TransactionPath {
  readonly name: string;
  open(database: PostgresDatabase): Promise<Opened>;
  /**
   * Starts a statement that the driver fails and the server never runs, so the
   * transaction stays healthy on the server.
   */
  unsent(
    transaction: PostgresQueryable,
    insert: string,
  ): { readonly call: Promise<unknown>; readonly failure: Error };
}

/** On postgres.js: its own signal withdraws the statement before it is sent. */
function withdrawn(transaction: PostgresQueryable, insert: string) {
  const controller = new AbortController();
  const failure = new Error('the caller left');
  const call = transaction.query(insert, [9], { signal: controller.signal });
  controller.abort(failure);
  return { call, failure };
}

/** On pg: the parameter does not serialize. */
function unserializable(transaction: PostgresQueryable, insert: string) {
  const failure = new Error('no offset');
  class Unserializable extends Date {
    override getTimezoneOffset(): number {
      throw failure;
    }
  }
  return { call: transaction.query(insert, [new Unserializable()]), failure };
}

/** A transaction over one connection that `reserve` lends. */
async function onReserved(opened: Lending): Promise<Opened> {
  const resources = new AsyncDisposableStack();
  resources.use(opened);
  const queryable = resources.use(await opened.queryable.reserve());
  return {
    queryable,
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

const [postgresJsAdapter, nodePostgresAdapter] = adapters;

const poolOfPostgresJs: TransactionPath = {
  name: 'PostgresJsQueryable',
  open: async (database) => postgresJsAdapter.open(database, database, 2),
  unsent: withdrawn,
};

/** The paths where a work can undo a failure: postgres.js's `sql.begin` rolls back after any failure. */
const savepointPaths: readonly TransactionPath[] = [
  {
    name: 'NodePostgresQueryable',
    open: async (database) => nodePostgresAdapter.open(database, database, 2),
    unsent: unserializable,
  },
  {
    name: 'NodePostgresQueryable.reserve()',
    open: (database) =>
      onReserved(nodePostgresAdapter.open(database, database, 2)),
    unsent: unserializable,
  },
  {
    name: 'PostgresJsQueryable.reserve()',
    open: (database) =>
      onReserved(postgresJsAdapter.open(database, database, 2)),
    unsent: withdrawn,
  },
  {
    name: 'PostgresJsReservedQueryable',
    open: async (database) => {
      const resources = new AsyncDisposableStack();
      const sql = resources.use(postgresJs(database, database, 2));
      const reserved = resources.use(await sql.reserve());
      return {
        queryable: new PostgresJsReservedQueryable(reserved),
        [Symbol.asyncDispose]: () => resources.disposeAsync(),
      };
    },
    unsent: withdrawn,
  },
];

const insert = 'INSERT INTO messages (id) VALUES ($1)';

/** The queryable of a path, with an empty table `messages`. */
async function openMessages(
  path: TransactionPath,
  database: PostgresDatabase,
): Promise<Opened> {
  const opened = await path.open(database);
  await opened.queryable.query(
    'CREATE TABLE messages (id int PRIMARY KEY)',
    [],
  );
  return opened;
}

async function storedIds(queryable: PostgresQueryable): Promise<unknown[]> {
  const rows = await queryable.query('SELECT id FROM messages ORDER BY id', []);
  return rows.map((row) => row['id']);
}

void suite.each([poolOfPostgresJs, ...savepointPaths], (path) =>
  suite(`the end of a transaction of ${path.name}`, () => {
    void test.each(
      [
        {
          by: 'a statement',
          attempt: (transaction: PostgresQueryable) =>
            transaction.query(insert, [1]),
        },
        {
          by: 'a statement of a nested transaction',
          attempt: (transaction: PostgresQueryable) =>
            transaction.transaction((nested) => nested.query(insert, [1])),
        },
      ],
      ({ by, attempt }) =>
        test(`a transaction whose work catches the failure of ${by} rejects with that failure, and stores nothing`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            await assert.rejects(
              attempt(transaction),
              PostgresUniqueConstraintViolationError,
            );
          });

          // Assert
          await assert.rejects(outcome, PostgresUniqueConstraintViolationError);
          assert.deepEqual(await storedIds(queryable), []);
        }),
    );

    void test.each(
      [
        { end: 'committed', fail: false, stored: [1] },
        { end: 'rolled back', fail: true, stored: [] },
      ],
      ({ end, fail, stored }) =>
        test(`a statement and a nested transaction after the transaction ${end} reject with PostgresTransactionAlreadyClosedError, and store nothing`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;
          const views: PostgresQueryable[] = [];
          await Promise.allSettled([
            queryable.transaction(async (transaction) => {
              views.push(transaction);
              await transaction.query(insert, [1]);
              if (fail) throw new Error('the work failed');
            }),
          ]);
          const [ended] = views;
          assert.ok(ended);

          // Act
          const statement = ended.query(insert, [2]);
          const nested = ended.transaction((inner) => inner.query(insert, [3]));

          // Assert
          await assert.rejects(
            statement,
            PostgresTransactionAlreadyClosedError,
          );
          await assert.rejects(nested, PostgresTransactionAlreadyClosedError);
          assert.deepEqual(await storedIds(queryable), stored);
        }),
    );

    test('a transaction whose work left a failed statement unawaited rejects with its failure, and stores nothing', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;

      // Act
      const outcome = queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        void transaction.query(insert, [1]);
      });

      // Assert
      await assert.rejects(outcome, PostgresUniqueConstraintViolationError);
      assert.deepEqual(await storedIds(queryable), []);
    });

    test('a transaction whose work left a statement unawaited that never reached the server rejects with its failure, and stores nothing', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;
      const failures: Error[] = [];

      // Act
      const outcome = queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        failures.push(path.unsent(transaction, insert).failure);
      });

      // Assert
      await assert.rejects(outcome, (error) => error === failures[0]);
      assert.deepEqual(await storedIds(queryable), []);
    });

    test('a transaction whose work left a statement with an aborted signal unawaited rejects with its reason, and stores nothing', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;
      const reason = new Error('the caller left');

      // Act
      const outcome = queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        void transaction.query(insert, [2], {
          signal: AbortSignal.abort(reason),
        });
      });

      // Assert
      await assert.rejects(outcome, (error) => error === reason);
      assert.deepEqual(await storedIds(queryable), []);
    });

    test('a transaction whose work caught the failure of a statement that never reached the server, and then throws another failure, rejects with what it threw', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;

      // Act
      const outcome = queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        const { call, failure } = path.unsent(transaction, insert);
        await assert.rejects(call, (error) => error === failure);
        await transaction.query(insert, [1]);
      });

      // Assert
      await assert.rejects(outcome, PostgresUniqueConstraintViolationError);
      assert.deepEqual(await storedIds(queryable), []);
    });

    test('a transaction whose work throws the 25P02 of a later statement rejects with the failure of the first', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;

      // Act: the second INSERT fails, and the third gets 25P02.
      const outcome = queryable.transaction(async (transaction) => {
        void transaction.query(insert, [1]);
        void transaction.query(insert, [1]);
        await transaction.query(insert, [2]);
      });

      // Assert
      await assert.rejects(outcome, PostgresUniqueConstraintViolationError);
      assert.deepEqual(await storedIds(queryable), []);
    });

    test('a sibling of a failed statement in a Promise.all, which goes on after the rollback, stores nothing', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;
      const rolledBack = new Latch();
      const siblings: Promise<unknown>[] = [];

      // Act
      const outcome = queryable.transaction(async (transaction) => {
        const sibling = (async () => {
          await rolledBack.wait();
          return transaction.query(insert, [2]);
        })();
        siblings.push(sibling);
        await Promise.all([
          sibling,
          transaction.query('INSERT INTO missing (id) VALUES (1)', []),
        ]);
      });
      await assert.rejects(outcome, PostgresTableDoesNotExistError);
      rolledBack.open();

      // Assert
      const [sibling] = siblings;
      assert.ok(sibling);
      await assert.rejects(sibling, PostgresTransactionAlreadyClosedError);
      assert.deepEqual(await storedIds(queryable), []);
    });
  }),
);

void test.each(savepointPaths, (path) =>
  test(`${path.name}: a failure that the work undoes with ROLLBACK TO SAVEPOINT, and one that it catches of a statement that never reached the server, do not fail the transaction, which commits`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;

    // Act
    const value = await queryable.transaction(async (transaction) => {
      await transaction.query(insert, [1]);
      await transaction.query('SAVEPOINT attempt', []);
      await assert.rejects(
        transaction.query(insert, [1]),
        PostgresUniqueConstraintViolationError,
      );
      await transaction.query('ROLLBACK TO SAVEPOINT attempt', []);
      const { call, failure } = path.unsent(transaction, insert);
      await assert.rejects(call, (error) => error === failure);
      await transaction.query(insert, [2]);
      return 'committed';
    });

    // Assert
    assert.equal(value, 'committed');
    assert.deepEqual(await storedIds(queryable), [1, 2]);
  }),
);

void suite('PostgresJsReservedQueryable over a reserved connection', () => {
  test('its calls and its transactions, a nested one too, see the TEMP table that the connection made', async () => {
    // Arrange: a pool of 2, so a call on another connection would not see the table.
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 2);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    await queryable.query('CREATE TEMP TABLE staged (id int)', []);
    const insert = 'INSERT INTO staged (id) VALUES ($1)';

    // Act
    await queryable.transaction(async (transaction) => {
      await transaction.query(insert, [1]);
      await transaction.transaction(async (nested) => {
        await nested.query(insert, [2]);
      });
    });

    // Assert
    const rows = await queryable.query('SELECT id FROM staged ORDER BY id', []);
    assert.deepEqual(
      rows.map((row) => row['id']),
      [1, 2],
    );
  });

  test('a transaction sends BEGIN with its first statement, and COMMIT with the statements that its work left unawaited', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    const wire = new Wire();
    await using proxy = createServer((client) =>
      wire.relay(client, database),
    ).listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const address = boundAddress(proxy);
    await using sql = postgresJs(
      database,
      { host: '127.0.0.1', port: address.port },
      1,
    );
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    await queryable.query('CREATE TABLE messages (id int)', []);
    const insert = 'INSERT INTO messages (id) VALUES ($1)';
    await queryable.query(insert, [0]);

    // Act
    await queryable.transaction(async (transaction) => {
      await transaction.query(insert, [1]);
      void transaction.query(insert, [2]);
      void transaction.query(insert, [3]);
    });

    // Assert: BEGIN and the first INSERT, then the last two and COMMIT.
    assert.deepEqual(wire.transactions(), [
      { texts: [insert, insert, insert], flights: 2 },
    ]);
    const rows = await queryable.query(
      'SELECT id FROM messages ORDER BY id',
      [],
    );
    assert.deepEqual(
      rows.map((row) => row['id']),
      [0, 1, 2, 3],
    );
  });

  test('a transaction runs at the isolation level that it asks for', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 1);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    const levels: unknown[] = [];

    // Act
    await queryable.transaction(
      async (transaction) => {
        const [row] = await transaction.query('SHOW transaction_isolation', []);
        levels.push(row?.['transaction_isolation']);
      },
      { isolationLevel: 'serializable' },
    );

    // Assert
    assert.deepEqual(levels, ['serializable']);
  });

  test('a statement of a transaction with a signal that already aborted rejects with its reason, and the server never runs it', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 1);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    await queryable.query('CREATE TABLE messages (id int)', []);
    const reason = new Error('the caller left');
    const outcomes: unknown[] = [];

    // Act: the work catches the rejection, so the transaction commits.
    await queryable.transaction(async (transaction) => {
      try {
        await transaction.query('INSERT INTO messages (id) VALUES ($1)', [1], {
          signal: AbortSignal.abort(reason),
        });
      } catch (error) {
        outcomes.push(error);
      }
    });

    // Assert
    assert.deepEqual(outcomes, [reason]);
    assert.deepEqual(
      [...(await queryable.query('SELECT id FROM messages', []))],
      [],
    );
  });

  test('a transaction gives the value of its work once it commits, and a nested transaction gives the value of its own work', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 1);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    await queryable.query('CREATE TABLE messages (id int)', []);

    // Act
    const value = await queryable.transaction(async (outer) => {
      await outer.query('INSERT INTO messages (id) VALUES ($1)', [1]);
      const nested = await outer.transaction(async (inner) =>
        inner.query('SELECT count(*)::int AS n FROM messages', []),
      );
      return { nested: nested.map((row) => row['n']) };
    });

    // Assert
    assert.deepEqual(value, { nested: [1] });
    const rows = await queryable.query('SELECT id FROM messages', []);
    assert.deepEqual(
      rows.map((row) => row['id']),
      [1],
    );
  });

  test('a transaction whose work throws rolls back, and rejects with that error', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 1);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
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

  test('a statement after a transaction whose work threw before it sent anything rejects with PostgresTransactionAlreadyClosedError, and leaves no transaction open', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 2);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    await queryable.query('CREATE TABLE messages (id int PRIMARY KEY)', []);
    const [backend] = await queryable.query(
      'SELECT pg_backend_pid() AS pid',
      [],
    );
    const views: PostgresQueryable[] = [];
    const failure = new Error('the work failed');
    await assert.rejects(
      queryable.transaction(async (transaction) => {
        views.push(transaction);
        throw failure;
      }),
      (error) => error === failure,
    );
    const [ended] = views;
    assert.ok(ended);

    // Act
    const statement = ended.query(insert, [1]);

    // Assert
    await assert.rejects(statement, PostgresTransactionAlreadyClosedError);
    const [session] = await sql.unsafe<{ state: string }[]>(
      'SELECT state FROM pg_stat_activity WHERE pid = $1',
      [Number(backend?.['pid'])],
    );
    assert.equal(session?.state, 'idle');
    assert.deepEqual(await storedIds(queryable), []);
  });

  void test.each(
    [
      { work: 'succeeds', text: insert },
      { work: 'fails', text: 'INSERT INTO missing (id) VALUES ($1)' },
    ],
    ({ work, text }) =>
      test(`a transaction whose BEGIN Postgres refuses rejects with that refusal, also when the statement after it ${work}`, async () => {
        // Arrange: a level that Postgres does not know, as a host in JavaScript can give it.
        await using database = await new Postgres({
          environment: process.env,
        }).database();
        await using sql = postgresJs(database, database, 1);
        await using reserved = await sql.reserve();
        const queryable = new PostgresJsReservedQueryable(reserved);
        await queryable.query('CREATE TABLE messages (id int)', []);
        const options = Object.assign(
          { isolationLevel: 'serializable' as const },
          { isolationLevel: 'snapshot' },
        );

        // Act
        const outcome = queryable.transaction(
          (transaction) => transaction.query(text, [1]),
          options,
        );

        // Assert
        await assert.rejects(outcome, {
          name: 'PostgresError',
          sqlState: '42601',
        });
      }),
  );

  test('a transaction whose COMMIT Postgres answers with ROLLBACK rejects with PostgresError 25P02', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 1);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    await queryable.query('CREATE TABLE messages (id int)', []);

    // Act: a call of the queryable itself runs on the same connection, in the transaction, and fails it.
    const outcome = queryable.transaction(async (transaction) => {
      await transaction.query('INSERT INTO messages (id) VALUES ($1)', [1]);
      await assert.rejects(queryable.query('SELECT 1 / $1::int AS n', [0]), {
        name: 'PostgresError',
        sqlState: '22012',
      });
    });

    // Assert
    await assert.rejects(
      outcome,
      (error) => error instanceof PostgresError && error.sqlState === '25P02',
    );
    assert.deepEqual(
      [...(await queryable.query('SELECT id FROM messages', []))],
      [],
    );
  });
});

/**
 * What the client of one connection sent, message by message: a Parse, Bind
 * or Describe of a statement with the statement's text, a simple Query with
 * its text, a Flush, or another message, each with the flight that sent it.
 */
type Sent = { readonly flight: number } & (
  | { readonly type: 'P' | 'B' | 'D' | 'Q'; readonly text: string }
  | { readonly type: 'H' | 'other' }
);

/**
 * A TCP proxy to Postgres that reads what each client connection sends, in
 * the frontend protocol of Postgres.
 *
 * Copy ledger: copied from elt
 * packages/destinations/postgresql/src/round-trips.test.ts (`Wire` and
 * `relay`, elt 686b8a2a). Changed: the test makes the server with node:net,
 * as the other proxies of this file do (sql has no dependency on
 * @zukhruf/net), so `Wire` only keeps the record and relays a connection;
 * `runs()` is left out, as no test here reads it, and `parses()` is added. Mirror each fix of the
 * protocol reading in both copies until a third consumer extracts it.
 */
class Wire {
  readonly #connections: Sent[][] = [];

  /** Relays one client connection to `server`, and records what the client sends. */
  relay(client: Socket, server: Connection): void {
    const sent: Sent[] = [];
    this.#connections.push(sent);
    relay(client, connect(server.port, server.host), sent);
  }

  /**
   * The texts of the statements whose Describe the client waited for, on
   * each connection, in order: postgres.js sends Parse, Describe and Flush
   * for a statement whose parameter types it does not know, and its Bind
   * only once the server answered; a statement whose types it knows goes
   * out as Parse, Describe, Bind, Execute and Sync at once, and a statement
   * that the session prepared before as Bind, Execute and Sync.
   */
  waits(): string[][] {
    return this.#connections.map((sent) =>
      sent.flatMap((message, index) =>
        message.type === 'D' && sent[index + 1]?.type === 'H'
          ? [message.text]
          : [],
      ),
    );
  }

  /** The texts of the statements that each connection parsed, in order. */
  parses(): string[][] {
    return this.#connections.map((sent) =>
      sent.flatMap((message) => (message.type === 'P' ? [message.text] : [])),
    );
  }

  /**
   * Each transaction of each connection, from its BEGIN to its COMMIT: the
   * texts it ran, by Bind or by simple Query, and how many flights it took,
   * each one a wait for the server.
   */
  transactions(): { readonly texts: string[]; readonly flights: number }[] {
    return this.#connections.flatMap((sent) => {
      const ran = sent.flatMap((message) =>
        message.type === 'B' || message.type === 'Q' ? [message] : [],
      );
      return ran.flatMap((begin, index) => {
        if (begin.text !== 'BEGIN') return [];
        const rest = ran.slice(index + 1);
        const end = rest.findIndex(({ text }) =>
          ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text),
        );
        const commit = rest[end];
        if (commit?.text !== 'COMMIT') return [];
        return [
          {
            texts: rest.slice(0, end).map(({ text }) => text),
            flights: commit.flight - begin.flight + 1,
          },
        ];
      });
    });
  }
}

/**
 * Sends each byte as it comes, both ways, and reads the client's messages
 * into sent. The first message of a client has no type byte: a startup, or
 * a request for TLS that comes before it, which the server answers with one
 * byte.
 * A flight is what the client sends from a moment the server has answered
 * all it was sent until the next such moment: a Sync or a simple Query is
 * answered by a ReadyForQuery, and a Flush, once each of those before it is
 * answered, by the reply that ends what it flushed: the RowDescription or
 * NoData of a Describe, the suspension or end of a cursor's Execute, or an
 * error. Each flight after the first waited for the server.
 */
function relay(client: Socket, upstream: Socket, sent: Sent[]): void {
  const statements = new Map<string, string>();
  const parsed = (name: string) =>
    statements.get(name) ?? assert.fail(`statement ${name} was never parsed`);
  let started = false;
  let pending: Buffer = Buffer.alloc(0);
  let flight = 0;
  let answered = true;
  // The startup is answered by a ReadyForQuery too.
  let syncs = 1;
  let readies = 0;
  let describing = false;
  let tlsAnswer = false;
  let replies: Buffer = Buffer.alloc(0);
  const cString = (body: Buffer, from: number) => {
    const end = body.indexOf(0, from);
    return { value: body.toString('utf8', from, end), next: end + 1 };
  };
  const flown = () => {
    if (answered) {
      flight += 1;
      answered = false;
    }
    return flight;
  };
  client.on('data', (data: Buffer) => {
    upstream.write(data);
    pending = Buffer.concat([pending, data]);
    for (;;) {
      if (!started) {
        if (pending.length < 8) return;
        const length = pending.readInt32BE(0);
        if (pending.length < length) return;
        started = pending.readInt32BE(4) === 196608;
        tlsAnswer = !started;
        flown();
        pending = pending.subarray(length);
        continue;
      }
      if (pending.length < 5) return;
      const length = pending.readInt32BE(1);
      if (pending.length < 1 + length) return;
      const type = pending.toString('latin1', 0, 1);
      const body = pending.subarray(5, 1 + length);
      pending = pending.subarray(1 + length);
      const at = flown();
      if (type === 'S' || type === 'Q') syncs += 1;
      if (type === 'H') describing = true;
      if (type === 'P') {
        const name = cString(body, 0);
        const text = cString(body, name.next).value;
        statements.set(name.value, text);
        sent.push({ flight: at, type, text });
      } else if (type === 'B') {
        const portal = cString(body, 0);
        const name = cString(body, portal.next).value;
        sent.push({ flight: at, type, text: parsed(name) });
      } else if (type === 'Q')
        sent.push({ flight: at, type, text: cString(body, 0).value });
      else if (type === 'D' && body.toString('latin1', 0, 1) === 'S')
        sent.push({ flight: at, type, text: parsed(cString(body, 1).value) });
      else sent.push({ flight: at, type: type === 'H' ? 'H' : 'other' });
    }
  });
  upstream.on('data', (data: Buffer) => {
    replies = Buffer.concat([replies, data]);
    if (tlsAnswer && replies.length > 0) {
      tlsAnswer = false;
      replies = replies.subarray(1);
    }
    for (;;) {
      if (replies.length < 5) break;
      const length = replies.readInt32BE(1);
      if (replies.length < 1 + length) break;
      const type = replies.toString('latin1', 0, 1);
      replies = replies.subarray(1 + length);
      if (type === 'Z') readies += 1;
      if (['T', 'n', 's', 'C', 'E'].includes(type) && readies === syncs)
        describing = false;
      if (readies === syncs && !describing) answered = true;
    }
    client.write(data);
  });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  for (const socket of [client, upstream]) {
    socket.on('close', close);
    socket.on('error', close);
  }
}
