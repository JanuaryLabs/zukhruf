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
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import postgres from 'postgres';

import { Latch, timeout, untilAborted } from '@zukhruf/async';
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
  type PostgresConnection,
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
      // As pg asks of each host: the socket of a backend that the server ended
      // can fail after its client left the pool, and pg-pool emits that here.
      owned.pool.on('error', () => {});
      return {
        queryable: new NodePostgresQueryable(owned.pool),
        [Symbol.asyncDispose]: async () => {
          // The client of a cancel that came too late goes back after the call
          // that it was for, and the disposal of the pool reports it as a leak.
          while (owned.pool.totalCount > owned.pool.idleCount)
            await setImmediate();
          await owned[Symbol.asyncDispose]();
        },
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

/** A statement that never reaches the server, and what its call rejects with. */
interface Unsent {
  readonly call: Promise<unknown>;
  readonly failure: Error;
}

interface TransactionPath {
  readonly name: string;
  open(database: PostgresDatabase, at: Connection): Promise<Opened>;
  /**
   * Starts a statement that the driver fails and the server never runs, so the
   * transaction stays healthy on the server.
   */
  unsent(transaction: PostgresQueryable, insert: string): Unsent;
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
  open: async (database, at) => postgresJsAdapter.open(database, at, 2),
  unsent: withdrawn,
};

/** The paths where a work can undo a failure: postgres.js's `sql.begin` rolls back after any failure. */
const savepointPaths: readonly TransactionPath[] = [
  {
    name: 'NodePostgresQueryable',
    open: async (database, at) => nodePostgresAdapter.open(database, at, 2),
    unsent: unserializable,
  },
  {
    name: 'NodePostgresQueryable.reserve()',
    open: (database, at) =>
      onReserved(nodePostgresAdapter.open(database, at, 2)),
    unsent: unserializable,
  },
  {
    name: 'PostgresJsQueryable.reserve()',
    open: (database, at) => onReserved(postgresJsAdapter.open(database, at, 2)),
    unsent: withdrawn,
  },
  {
    name: 'PostgresJsReservedQueryable',
    open: async (database, at) => {
      const resources = new AsyncDisposableStack();
      const sql = resources.use(postgresJs(database, at, 2));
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

/** The queryable of a path to the database, through `at`, with an empty table `messages`. */
async function openMessages(
  path: TransactionPath,
  database: PostgresDatabase,
  at: Connection = database,
): Promise<Opened> {
  const opened = await path.open(database, at);
  await opened.queryable.query(
    'CREATE TABLE messages (id int PRIMARY KEY)',
    [],
  );
  return opened;
}

/** Makes a COMMIT fail with 23514 when its transaction inserted into `messages`, which only the COMMIT checks. */
const REFUSED_AT_COMMIT = `
  CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'out of stock' USING ERRCODE = '23514'; END $$;
  CREATE CONSTRAINT TRIGGER at_commit AFTER INSERT ON messages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse();`;

/** Whether a call was refused because its transaction is over. */
function closed(outcome: PromiseSettledResult<unknown>): boolean {
  return (
    outcome.status === 'rejected' &&
    outcome.reason instanceof PostgresTransactionAlreadyClosedError
  );
}

/** An isolation level that Postgres does not know, as a host in JavaScript can give it. */
const unknownLevel = Object.assign(
  { isolationLevel: 'serializable' as const },
  { isolationLevel: 'snapshot' },
);

async function storedIds(queryable: PostgresQueryable): Promise<unknown[]> {
  const rows = await queryable.query('SELECT id FROM messages ORDER BY id', []);
  return rows.map((row) => row['id']);
}

/** Ends well when a cancel stops its wait for the gate. */
const ENDS_AT_A_CANCEL =
  'DO $$ BEGIN PERFORM id FROM gate; EXCEPTION WHEN query_canceled THEN NULL; END $$';

/** Waits for the gate again when a cancel stops its wait. */
const GOES_ON_AFTER_A_CANCEL =
  'DO $$ BEGIN LOOP BEGIN PERFORM id FROM gate; EXIT; EXCEPTION WHEN query_canceled THEN NULL; END; END LOOP; END $$';

/** The COMMIT of a transaction that ran `HOLD_COMMIT` waits for the gate, in a deferred trigger. */
const HELD_AT_COMMIT = `
  CREATE TABLE held (id int);
  CREATE FUNCTION wait_for_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM id FROM gate; RETURN NULL; END $$;
  CREATE CONSTRAINT TRIGGER at_commit AFTER INSERT ON held DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wait_for_gate();`;
const HOLD_COMMIT = 'INSERT INTO held (id) VALUES (1)';

/** A statement without parameters, which goes in one text with others. */
const TWO = 'INSERT INTO messages VALUES (2)';

type Observer = ReturnType<PostgresDatabase['pool']>;

/** The process id of the backend that waits for a lock, once one does. */
async function heldBackend(
  observer: Observer,
  signal: AbortSignal,
): Promise<number> {
  for (;;) {
    signal.throwIfAborted();
    const { rows } = await observer.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
    );
    const [row] = rows;
    if (row !== undefined) return row.pid;
  }
}

/** Makes each later connection cancel with a `pg_cancel_backend` that waits for the lock 43 before it cancels, and holds that lock until the disposal. The disposal of such a connection waits for its cancel, so a test disposes this first. */
async function heldCancels(
  database: PostgresDatabase,
): Promise<DisposableStack> {
  // A client that stays out of the pool, which would end it after its idle time.
  const holder = await database.pool({ max: 1 }).connect();
  await holder.query(`
    CREATE TABLE landed (backend int);
    CREATE FUNCTION public.pg_cancel_backend(backend int) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN
      PERFORM pg_advisory_xact_lock(43);
      INSERT INTO landed VALUES (backend);
      RETURN pg_catalog.pg_cancel_backend(backend);
    END $$;
    ALTER DATABASE ${database.database} SET search_path = public, pg_catalog;
    SELECT pg_advisory_lock(43)`);
  const held = new DisposableStack();
  held.defer(() => {
    holder.release(true);
  });
  return held;
}

/** Waits until a cancel of `heldCancels` reached the server. */
async function heldCancel(
  observer: Observer,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const { rows } = await observer.query(
      "SELECT 1 FROM pg_stat_activity WHERE wait_event = 'advisory' AND datname = current_database()",
    );
    if (rows.length > 0) return;
  }
}

/** Waits until the backend ended. */
async function noBackend(
  observer: Observer,
  pid: number,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const { rows } = await observer.query(
      'SELECT 1 FROM pg_stat_activity WHERE pid = $1',
      [pid],
    );
    if (rows.length === 0) return;
  }
}

/** Waits until the backend runs no statement. */
async function idleBackend(
  observer: Observer,
  pid: number,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const { rows } = await observer.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state LIKE 'idle%'",
      [pid],
    );
    if (rows.length > 0) return;
  }
}

/** Waits until no backend but the one that holds the gate runs a statement or a transaction. */
async function noneBusy(
  observer: Observer,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const { rows } = await observer.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND state <> 'idle' AND pid <> pg_backend_pid() AND query NOT LIKE 'LOCK TABLE gate%'",
    );
    if (rows.length === 0) return;
  }
}

void test.each([poolOfPostgresJs, ...savepointPaths], (path) =>
  test(`a second inner transaction of a transaction of ${path.name}, while the first one runs, rejects with a TypeError, so no update of one counter is lost`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;
    await queryable.query(insert, [0]);
    const read = new Latch();
    const refused = new Latch();
    using goesOn = new DisposableStack();
    goesOn.defer(() => refused.open());
    const addOne = async (inner: PostgresQueryable, goOn: Promise<void>) => {
      const [row] = await inner.query('SELECT id FROM messages FOR UPDATE', []);
      read.open();
      await goOn;
      await inner.query('UPDATE messages SET id = $1', [
        Number(row?.['id']) + 1,
      ]);
    };

    // Act
    await queryable.transaction(async (transaction) => {
      const first = transaction.transaction((inner) =>
        addOne(inner, refused.wait()),
      );
      await read.wait();
      await assert.rejects(
        transaction.transaction((inner) => addOne(inner, Promise.resolve())),
        {
          name: 'TypeError',
          message:
            'An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.',
        },
      );
      refused.open();
      await first;
      await transaction.transaction((inner) =>
        addOne(inner, Promise.resolve()),
      );
    });

    // Assert
    assert.deepEqual(await storedIds(queryable), [2]);
  }),
);

void test.each([poolOfPostgresJs, ...savepointPaths], (path) =>
  test(`a statement on a transaction of ${path.name}, while an inner transaction of it runs, rejects with a TypeError and changes no row, so no update of one counter is lost`, async () => {
    // Arrange: the counter is the row below 100.
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;
    await queryable.query(insert, [0]);
    await queryable.query(insert, [100]);

    // Act
    const outcomes = await queryable.transaction(async (transaction) => {
      const read = new Latch();
      const called = new Latch();
      const inner = transaction.transaction(async (own) => {
        const [row] = await own.query(
          'SELECT id FROM messages WHERE id < 100 FOR UPDATE',
          [],
        );
        read.open();
        await called.wait();
        await own.query('UPDATE messages SET id = $1 WHERE id < 100', [
          Number(row?.['id']) + 1,
        ]);
      });
      await read.wait();
      const beside = await Promise.allSettled([
        transaction.query('UPDATE messages SET id = id + 1', []),
      ]);
      called.open();
      return [...beside, ...(await Promise.allSettled([inner]))];
    });

    // Assert
    const [counter, other] = await storedIds(queryable);
    const accepted = outcomes.filter(({ status }) => status === 'fulfilled');
    assert.equal(counter, accepted.length, 'an accepted update is lost');
    assert.equal(other, 100);
    assert.deepEqual(outcomes, [
      {
        status: 'rejected',
        reason: new TypeError(
          'An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.',
        ),
      },
      { status: 'fulfilled', value: undefined },
    ]);
  }),
);

void test.each([poolOfPostgresJs, ...savepointPaths], (path) =>
  test(`a statement on an inner transaction that ended, in a transaction of ${path.name}, rejects with PostgresTransactionAlreadyClosedError and stores nothing, and the outer one commits`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;

    // Act
    const late = await queryable.transaction(async (transaction) => {
      const ended = await transaction.transaction(async (inner) => {
        await inner.query(insert, [1]);
        return inner;
      });
      const [outcome] = await Promise.allSettled([ended.query(insert, [2])]);
      await transaction.query(insert, [3]);
      return outcome;
    });

    // Assert
    assert.deepEqual(late, {
      status: 'rejected',
      reason: new PostgresTransactionAlreadyClosedError(
        'The transaction has already been committed or rolled back.',
        undefined,
      ),
    });
    assert.deepEqual(await storedIds(queryable), [1, 3]);
  }),
);

void test.each([poolOfPostgresJs, ...savepointPaths], (path) =>
  test(`an inner transaction on one that ended, in a transaction of ${path.name}, which nobody reads, rolls the transaction back, which rejects with PostgresTransactionAlreadyClosedError`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;

    // Act
    const outcome = queryable.transaction(async (transaction) => {
      await transaction.query(insert, [1]);
      const ended = await transaction.transaction(async (inner) => inner);
      void ended.transaction((inner) => inner.query(insert, [2]));
      await transaction.query(insert, [3]);
    });

    // Assert
    await assert.rejects(outcome, {
      name: 'PostgresTransactionAlreadyClosedError',
    });
    assert.deepEqual(await storedIds(queryable), []);
  }),
);

void test.each([poolOfPostgresJs, ...savepointPaths], (path) =>
  test(`an inner transaction that asks for an isolation level, in a transaction of ${path.name}, which nobody reads, rolls the transaction back, which rejects with the TypeError`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;

    // Act
    const outcome = queryable.transaction(async (transaction) => {
      await transaction.query(insert, [1]);
      void transaction.transaction((inner) => inner.query(insert, [2]), {
        isolationLevel: 'serializable',
      });
      await transaction.query(insert, [3]);
    });

    // Assert
    await assert.rejects(outcome, {
      name: 'TypeError',
      message:
        "A transaction that runs cannot change its isolation level, and an inner transaction joins the outer one; it got 'serializable'.",
    });
    assert.deepEqual(await storedIds(queryable), []);
  }),
);

const connectionRuns = {
  name: 'TypeError',
  message:
    'A transaction of the connection runs: run the call on the transaction that its work gets.',
};

void suite.each(savepointPaths.slice(1), (path) =>
  suite(
    `a second transaction of ${path.name}, while the first one runs`,
    () => {
      void test.each(
        [
          {
            ends: 'commits',
            end: async () => {},
            outcome: { status: 'fulfilled', value: undefined },
            stored: [1, 4],
          },
          {
            ends: 'rolls back',
            end: async () => {
              throw new Error('out of stock');
            },
            outcome: { status: 'rejected', reason: new Error('out of stock') },
            stored: [4],
          },
          {
            ends: 'aborts',
            end: async (controller: AbortController) => {
              controller.abort(new Error('the caller left'));
            },
            outcome: {
              status: 'rejected',
              reason: new Error('the caller left'),
            },
            stored: [4],
          },
        ],
        ({ ends: endsIt, end, outcome, stored }) =>
          test(`rejects with a TypeError and runs no work, and so does a third; the first one ${endsIt}, and the next one runs`, async () => {
            // Arrange
            await using database = await new Postgres({
              environment: process.env,
            }).database();
            await using opened = await openMessages(path, database);
            const { queryable } = opened;
            const controller = new AbortController();
            const inserted = new Latch();
            const refused = new Latch();
            using goesOn = new DisposableStack();
            goesOn.defer(() => refused.open());
            const first = Promise.allSettled([
              queryable.transaction(
                async (transaction) => {
                  await transaction.query(insert, [1]);
                  inserted.open();
                  await refused.wait();
                  await end(controller);
                },
                { signal: controller.signal },
              ),
            ]);
            await inserted.wait();

            // Act
            for (const id of [2, 3])
              await assert.rejects(
                queryable.transaction((transaction) =>
                  transaction.query(insert, [id]),
                ),
                connectionRuns,
              );
            refused.open();
            const [ended] = await first;
            await queryable.transaction((transaction) =>
              transaction.query(insert, [4]),
            );

            // Assert
            assert.deepEqual(ended, outcome);
            assert.deepEqual(await storedIds(queryable), stored);
          }),
      );

      test('with a signal that already aborted, rejects with its reason, and the first one commits', async () => {
        // Arrange
        await using database = await new Postgres({
          environment: process.env,
        }).database();
        await using opened = await openMessages(path, database);
        const { queryable } = opened;
        const reason = new Error('the caller left');
        const inserted = new Latch();
        const refused = new Latch();
        using goesOn = new DisposableStack();
        goesOn.defer(() => refused.open());
        const first = queryable.transaction(async (transaction) => {
          await transaction.query(insert, [1]);
          inserted.open();
          await refused.wait();
        });
        await inserted.wait();

        // Act
        const second = queryable.transaction(async () => {}, {
          signal: AbortSignal.abort(reason),
        });

        // Assert
        await assert.rejects(second, (error) => error === reason);
        refused.open();
        await first;
        assert.deepEqual(await storedIds(queryable), [1]);
      });
    },
  ),
);

void test.each(savepointPaths.slice(1), (path) =>
  test(`a transaction of ${path.name} runs right after a call whose signal had already aborted, which nobody awaited`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;
    const reason = new Error('the caller left');
    const aborted = Promise.allSettled([
      queryable.transaction((transaction) => transaction.query(insert, [1]), {
        signal: AbortSignal.abort(reason),
      }),
    ]);

    // Act
    await queryable.transaction((transaction) =>
      transaction.query(insert, [2]),
    );

    // Assert
    assert.deepEqual(await aborted, [{ status: 'rejected', reason }]);
    assert.deepEqual(await storedIds(queryable), [2]);
  }),
);

test('a transaction of a second PostgresJsReservedQueryable over one reserved connection, while one of the first runs, rejects with a TypeError', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  await using sql = postgresJs(database, database, 1);
  await using reserved = await sql.reserve();
  const refused = new Latch();
  using goesOn = new DisposableStack();
  goesOn.defer(() => refused.open());
  const first = new PostgresJsReservedQueryable(reserved).transaction(
    async (transaction) => {
      await refused.wait();
      return transaction.query('SELECT 1 AS one', []);
    },
  );

  // Act
  const second = new PostgresJsReservedQueryable(reserved).transaction(
    async () => {},
  );

  // Assert
  await assert.rejects(second, connectionRuns);
  refused.open();
  assert.deepEqual(
    (await first).map((row) => ({ ...row })),
    [{ one: 1 }],
  );
});

void test.each([poolOfPostgresJs, ...savepointPaths.slice(0, 1)], (path) =>
  test(`two transactions of ${path.name} at once run on a connection each: the one that throws leaves the rows of the other`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;
    const failure = new Error('out of stock');
    const first = new Latch();
    const second = new Latch();

    // Act
    const outcomes = await Promise.allSettled([
      queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        first.open();
        await second.wait();
        throw failure;
      }),
      queryable.transaction(async (transaction) => {
        await transaction.query(insert, [2]);
        second.open();
        await first.wait();
      }),
    ]);

    // Assert
    assert.deepEqual(outcomes, [
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: undefined },
    ]);
    assert.deepEqual(await storedIds(queryable), [2]);
  }),
);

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
          const late = await Promise.allSettled([
            ended.query(insert, [2]),
            ended.transaction((inner) => inner.query(insert, [3])),
          ]);

          // Assert
          assert.deepEqual(late.map(closed), [true, true]);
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
      const unsent: Unsent[] = [];
      const left = new Latch();

      // Act
      const outcome = queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        // On pg, the next statement stays in the queue of the client, and
        // fails, only after the server answered this one.
        void transaction.query('SELECT 1 AS one', []);
        unsent.push(path.unsent(transaction, insert));
        left.open();
      });
      const rejected = assert.rejects(
        outcome,
        (error) => error === unsent[0]?.failure,
      );
      // Read once the transaction decided and before Postgres can answer a
      // COMMIT: a transaction that commits then fails the assertion, and not
      // the test with an unhandled rejection.
      await left.wait();
      await setImmediate();
      await Promise.allSettled(unsent.map(({ call }) => call));

      // Assert
      await rejected;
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

    void test.each(
      [
        {
          helper: 'a function that awaits it',
          leave: (transaction: PostgresQueryable) => {
            const { call, failure } = path.unsent(transaction, insert);
            const helper = async () => {
              await call;
            };
            return { call: helper(), failure };
          },
        },
        {
          helper: 'a then',
          leave: (transaction: PostgresQueryable) => {
            const { call, failure } = path.unsent(transaction, insert);
            return { call: call.then(() => 'saved'), failure };
          },
        },
        {
          helper: 'a finally',
          leave: (transaction: PostgresQueryable) => {
            const { call, failure } = path.unsent(transaction, insert);
            return { call: call.finally(() => {}), failure };
          },
        },
        {
          helper: 'a nested transaction',
          leave: (transaction: PostgresQueryable) => {
            const unsent: Unsent[] = [];
            const call = transaction.transaction(async (nested) => {
              unsent.push(path.unsent(nested, insert));
              await unsent[0]?.call;
            });
            const [inner] = unsent;
            assert.ok(inner);
            return { call, failure: inner.failure };
          },
        },
      ],
      ({ helper, leave }) =>
        test(`a transaction whose work did not wait for ${helper} rejects with the failure of its statement that never reached the server, and stores nothing`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;
          const left: Unsent[] = [];

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            const unsent = leave(transaction);
            unsent.call.catch(() => {});
            left.push(unsent);
          });

          // Assert
          await assert.rejects(outcome, (error) => error === left[0]?.failure);
          assert.deepEqual(await storedIds(queryable), []);
        }),
    );

    void test.each(
      [
        {
          helper: 'a function',
          start: async (transaction: PostgresQueryable) => {
            await transaction.query(insert, [2]);
            await transaction.query(insert, [3]);
          },
        },
        {
          helper: 'a nested transaction',
          start: (transaction: PostgresQueryable) =>
            transaction.transaction(async (nested) => {
              await nested.query(insert, [2]);
              await nested.query(insert, [3]);
            }),
        },
      ],
      ({ helper, start }) =>
        test(`a transaction whose work returned while ${helper} was between two statements rejects with PostgresTransactionAlreadyClosedError, and stores neither`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;
          const helpers: Promise<PromiseSettledResult<void>[]>[] = [];

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            helpers.push(Promise.allSettled([start(transaction)]));
          });

          // Assert
          await assert.rejects(outcome, PostgresTransactionAlreadyClosedError);
          assert.deepEqual((await Promise.all(helpers)).flat().map(closed), [
            true,
          ]);
          assert.deepEqual(await storedIds(queryable), []);
        }),
    );

    test('a transaction whose work did not wait for a helper commits the one statement of the helper that was in flight', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;

      // Act
      const value = await queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        void transaction.query(insert, [2]).then(() => 'saved');
        return 'committed';
      });

      // Assert
      assert.equal(value, 'committed');
      assert.deepEqual(await storedIds(queryable), [1, 2]);
    });

    void test.each(
      [
        {
          left: 'its first statement',
          work: async (transaction: PostgresQueryable) => {
            await transaction.query('SELECT id FROM gate WHERE id = $1', [1]);
          },
        },
        {
          left: 'a statement that its work awaits',
          work: async (transaction: PostgresQueryable) => {
            await transaction.query(insert, [1]);
            await transaction.query('SELECT id FROM gate', []);
          },
        },
        {
          left: 'a statement of a helper, which ends well in spite of the cancel, and the helper sends another one',
          work: async (transaction: PostgresQueryable) => {
            await transaction.query(insert, [1]);
            void Promise.allSettled([
              transaction.query(ENDS_AT_A_CANCEL, []),
            ]).then(() => Promise.allSettled([transaction.query(insert, [2])]));
          },
        },
        {
          left: 'the last statement of a helper, which ends well in spite of the cancel',
          work: async (transaction: PostgresQueryable) => {
            await transaction.query(insert, [1]);
            void Promise.allSettled([transaction.query(ENDS_AT_A_CANCEL, [])]);
          },
        },
        {
          left: 'a statement of a helper, which the abort cancels',
          work: async (transaction: PostgresQueryable) => {
            await transaction.query(insert, [1]);
            void Promise.allSettled([
              transaction.query('SELECT id FROM gate', []),
            ]);
          },
        },
        {
          left: 'a statement that its work left unawaited, which the abort cancels',
          work: async (transaction: PostgresQueryable) => {
            await transaction.query(insert, [1]);
            void transaction.query('SELECT id FROM gate', []);
          },
        },
        {
          left: 'the ROLLBACK of a work that threw',
          work: async (transaction: PostgresQueryable) => {
            await transaction.query(insert, [1]);
            void transaction.query('SELECT id FROM gate', []);
            throw new Error('the work failed');
          },
        },
      ],
      ({ left, work }) =>
        test(`an abort of a transaction that waits for ${left}, rejects with the reason, and the next call runs outside the transaction and is stored`, async (t) => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;
          using _gate = await lockedGate(database);
          const observer = database.pool({ max: 1 });
          const controller = new AbortController();
          const reason = new Error('the caller left');
          const outcome = queryable.transaction(work, {
            signal: controller.signal,
          });
          outcome.catch(() => {});
          await heldBackend(observer, t.signal);

          // Act: the gate is still locked.
          controller.abort(reason);
          await assert.rejects(
            untilAborted(outcome, t.signal),
            (error) => error === reason,
          );
          await queryable.query(insert, [100]);

          // Assert
          await noneBusy(observer, t.signal);
          assert.deepEqual(await storedIds(queryable), [100]);
        }),
    );

    test('an abort of a transaction whose work waits for something other than a statement rejects with the reason, and the next call runs outside the transaction and is stored', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;
      const observer = database.pool({ max: 1 });
      const controller = new AbortController();
      const reason = new Error('the caller left');
      const inserted = new Latch();
      const outcome = queryable.transaction(
        async (transaction) => {
          await transaction.query(insert, [1]);
          inserted.open();
          await new Latch().wait();
        },
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      await untilAborted(inserted.wait(), t.signal);

      // Act
      controller.abort(reason);
      await assert.rejects(outcome, (error) => error === reason);
      await queryable.query(insert, [100]);

      // Assert
      await noneBusy(observer, t.signal);
      assert.deepEqual(await storedIds(queryable), [100]);
    });

    test('an abort of a transaction whose work awaits a statement that goes on after a cancel, and whose connection the server then ends, rejects with the reason, and stores nothing', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      using _gate = await lockedGate(database);
      const observer = database.pool({ max: 1 });
      const controller = new AbortController();
      const reason = new Error('the caller left');
      const outcome = opened.queryable.transaction(
        async (transaction) => {
          await transaction.query(insert, [1]);
          await transaction.query(GOES_ON_AFTER_A_CANCEL, []);
        },
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      const pid = await heldBackend(observer, t.signal);

      // Act
      controller.abort(reason);
      await observer.query('SELECT pg_terminate_backend($1)', [pid]);

      // Assert
      await assert.rejects(
        untilAborted(outcome, t.signal),
        (error) => error === reason,
      );
      await noneBusy(observer, t.signal);
      const { rows } = await observer.query('SELECT id FROM messages');
      assert.deepEqual(rows, []);
    });

    void test.each(
      [
        { next: 'inserts a row', later: [insert] },
        { next: 'returns', later: [] },
      ],
      ({ next, later }) =>
        test(`a transaction whose work catches the failure of a first statement that Postgres cannot parse, and ${next}, rejects with that failure, and stores nothing`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await Promise.allSettled([transaction.query('SELEC 1', [])]);
            for (const text of later)
              await Promise.allSettled([transaction.query(text, [1])]);
          });

          // Assert
          await assert.rejects(outcome, {
            name: 'PostgresError',
            sqlState: '42601',
            message: 'syntax error at or near "SELEC"',
          });
          assert.deepEqual(await storedIds(queryable), []);
        }),
    );

    void test.each(
      [
        { texts: ['COMMIT'], stored: [1] },
        { texts: ['COMMIT; BEGIN'], stored: [1] },
        { texts: ['ROLLBACK; BEGIN'], stored: [] },
        { texts: ['ROLLBACK; START TRANSACTION'], stored: [] },
        { texts: ['ROLLBACK'], stored: [] },
      ],
      ({ texts, stored }) =>
        test(`a transaction whose work sends ${texts.join(' and then ')} itself rejects with PostgresTransactionAlreadyClosedError, and so does the statement after it, which stores nothing`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;
          const later: PromiseSettledResult<unknown>[] = [];

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            for (const text of texts) await transaction.query(text, []);
            later.push(
              ...(await Promise.allSettled([transaction.query(insert, [2])])),
            );
          });

          // Assert
          await assert.rejects(outcome, PostgresTransactionAlreadyClosedError);
          assert.deepEqual(later.map(closed), [true]);
          assert.deepEqual(await storedIds(queryable), stored);
        }),
    );

    void test.each(
      [
        { texts: [`COMMIT; BEGIN; ${TWO}`], stored: [1] },
        { texts: ['COMMIT; SELECT 1/0'], stored: [1] },
        { texts: ['COMMIT; SELECT 1/0', 'SELECT 1'], stored: [1] },
        { texts: ['ROLLBACK; SELECT 1/0', TWO], stored: [2] },
        {
          texts: [`ROLLBACK; ${TWO}; COPY messages TO STDOUT`],
          stored: [2],
        },
        {
          texts: [`ROLLBACK; SELECT $é$ rollback to a $é$; ${TWO}`],
          stored: [2],
        },
      ].flatMap((sent) => [
        { ...sent, settles: 'resolves' },
        { ...sent, settles: 'throws' },
      ]),
      ({ texts, stored, settles }) =>
        test(`a transaction whose work sends ${texts.join(' and then ')} itself, whatever fails, and then ${settles} rejects with PostgresTransactionAlreadyClosedError`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            for (const text of texts)
              await Promise.allSettled([transaction.query(text, [])]);
            if (settles === 'throws') throw new Error('out of stock');
          });

          // Assert
          await assert.rejects(outcome, PostgresTransactionAlreadyClosedError);
          assert.deepEqual(await storedIds(queryable), stored);
        }),
    );

    void test.each(
      [
        { sends: 'COMMIT', texts: ['COMMIT'], stored: [1] },
        { sends: 'ROLLBACK', texts: ['ROLLBACK'], stored: [] },
        {
          sends: 'ROLLBACK and an INSERT in one text',
          texts: ['ROLLBACK; INSERT INTO messages VALUES (2)'],
          stored: [2],
        },
        {
          sends: 'ROLLBACK and an INSERT at once',
          texts: ['ROLLBACK', 'INSERT INTO messages VALUES (2)'],
          stored: [2],
        },
      ],
      ({ sends, texts, stored }) =>
        test(`a transaction whose work sends ${sends} itself and then throws rejects with PostgresTransactionAlreadyClosedError and not with the error of the work, since the package cannot undo what ran`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            await Promise.all(texts.map((text) => transaction.query(text, [])));
            throw new Error('out of stock');
          });

          // Assert
          await assert.rejects(outcome, PostgresTransactionAlreadyClosedError);
          assert.deepEqual(await storedIds(queryable), stored);
        }),
    );

    void test.each(
      [
        { texts: ['ROLLBACK', 'BEGIN'] },
        { texts: ['ROLLBACK', 'BEGIN', TWO] },
        { texts: ['ROLLBACK', 'START TRANSACTION', TWO] },
      ],
      ({ texts }) =>
        test(`a transaction whose work sends ${texts.join(' and ')} at once rejects with PostgresTransactionAlreadyClosedError, and so does the statement after them, which stores nothing`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;
          const later: PromiseSettledResult<unknown>[] = [];

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            await Promise.all(texts.map((text) => transaction.query(text, [])));
            later.push(
              ...(await Promise.allSettled([transaction.query(insert, [3])])),
            );
          });

          // Assert
          await assert.rejects(outcome, PostgresTransactionAlreadyClosedError);
          assert.deepEqual(later.map(closed), [true]);
          assert.deepEqual(await storedIds(queryable), []);
        }),
    );

    test('a transaction whose work left its own ROLLBACK, a BEGIN and an INSERT unawaited rejects with PostgresTransactionAlreadyClosedError', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;

      // Act
      const outcome = queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        for (const text of ['ROLLBACK', 'BEGIN', TWO])
          void transaction.query(text, []);
      });

      // Assert
      await assert.rejects(outcome, PostgresTransactionAlreadyClosedError);
      const stored = await storedIds(queryable);
      assert.equal(stored.includes(1), false);
    });

    void test.each(
      [
        { text: 'ROLLBACK', stored: [] },
        { text: 'COMMIT; BEGIN', stored: [1] },
      ],
      ({ text, stored }) =>
        test(`a transaction whose work left its own ${text} unawaited rejects with PostgresTransactionAlreadyClosedError`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            void transaction.query(text, []);
          });

          // Assert
          await assert.rejects(outcome, PostgresTransactionAlreadyClosedError);
          assert.deepEqual(await storedIds(queryable), stored);
        }),
    );

    test('a transaction whose work left a ROLLBACK TO SAVEPOINT unawaited commits', async () => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;

      // Act
      await queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        await transaction.query('SAVEPOINT s', []);
        void transaction.query('ROLLBACK TO s', []);
      });

      // Assert
      assert.deepEqual(await storedIds(queryable), [1]);
    });

    void test.each(
      [
        {
          sent: 'one statement after another',
          work: async (transaction: PostgresQueryable) => {
            await Promise.allSettled([transaction.query(insert, [1])]);
            await transaction.query(insert, [2]);
          },
        },
        {
          sent: 'one statement whose failure it catches',
          work: async (transaction: PostgresQueryable) => {
            await Promise.allSettled([transaction.query(insert, [1])]);
          },
        },
        {
          sent: 'its statements at once',
          work: async (transaction: PostgresQueryable) => {
            await Promise.all([
              transaction.query(insert, [1]),
              transaction.query(insert, [2]),
            ]);
          },
        },
        {
          sent: 'a text of two statements',
          work: async (transaction: PostgresQueryable) => {
            await transaction.query(
              'INSERT INTO messages VALUES (1); INSERT INTO messages VALUES (2)',
              [],
            );
          },
        },
      ],
      ({ sent, work }) =>
        test(`a transaction whose BEGIN Postgres refuses, and whose work sends ${sent}, rejects with the refusal, and stores nothing`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using opened = await openMessages(path, database);
          const { queryable } = opened;

          // Act
          const outcome = queryable.transaction(work, unknownLevel);

          // Assert
          await assert.rejects(outcome, {
            name: 'PostgresError',
            sqlState: '42601',
          });
          assert.deepEqual(await storedIds(queryable), []);
        }),
    );
  }),
);

test('an abort of a transaction of PostgresJsQueryable rejects at once with the reason, while Postgres still runs a statement that goes on after the cancel', async (t) => {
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
    // No limit: after one, postgres.js closes a connection whose cancel stopped nothing.
    cancel_timeout: 0,
  });
  const queryable = new PostgresJsQueryable(sql);
  await queryable.query('CREATE TABLE messages (id int PRIMARY KEY)', []);
  using gate = await lockedGate(database);
  const observer = database.pool({ max: 1 });
  const controller = new AbortController();
  const reason = new Error('the caller left');
  const outcome = queryable.transaction(
    async (transaction) => {
      await transaction.query(insert, [1]);
      await transaction.query(GOES_ON_AFTER_A_CANCEL, []);
    },
    { signal: controller.signal },
  );
  outcome.catch(() => {});
  await heldBackend(observer, t.signal);

  // Act
  controller.abort(reason);

  // Assert: the gate is still locked.
  await assert.rejects(
    untilAborted(outcome, t.signal),
    (error) => error === reason,
  );
  gate.dispose();
  await noneBusy(observer, t.signal);
  assert.deepEqual(await storedIds(queryable), []);
});

void suite.each(savepointPaths, (path) =>
  suite(
    `an abort of a transaction of ${path.name} whose work ended it itself`,
    () => {
      test.each(
        [
          { text: 'COMMIT', stored: [1] },
          { text: 'ROLLBACK; INSERT INTO messages VALUES (2)', stored: [2] },
          { text: 'COMMIT; SELECT 1/0', stored: [1] },
        ],
        ({ text, stored }) =>
          test(`with ${text} rejects with PostgresTransactionAlreadyClosedError and not with the reason, since a row is stored`, async () => {
            // Arrange
            await using database = await new Postgres({
              environment: process.env,
            }).database();
            await using opened = await openMessages(path, database);
            const { queryable } = opened;
            const controller = new AbortController();

            // Act
            const outcome = queryable.transaction(
              async (transaction) => {
                await transaction.query(insert, [1]);
                await Promise.allSettled([transaction.query(text, [])]);
                controller.abort(new Error('the caller left'));
              },
              { signal: controller.signal },
            );

            // Assert
            await assert.rejects(
              outcome,
              PostgresTransactionAlreadyClosedError,
            );
            assert.deepEqual(await storedIds(queryable), stored);
          }),
      );

      test('with a text that then failed, while the COMMIT of the package is on its way, rejects with PostgresTransactionAlreadyClosedError and not with the reason, since the row is stored', async () => {
        // Arrange
        await using database = await new Postgres({
          environment: process.env,
        }).database();
        const controller = new AbortController();
        await using relay = await relayTo(database, (chunk) => {
          if (chunk.includes('COMMIT\0'))
            controller.abort(new Error('the caller left'));
          return false;
        });
        await using opened = await openMessages(path, database, relay.at);
        const { queryable } = opened;

        // Act
        const outcome = queryable.transaction(
          async (transaction) => {
            await transaction.query(insert, [1]);
            await Promise.allSettled([
              transaction.query('COMMIT; SELECT 1/0', []),
            ]);
          },
          { signal: controller.signal },
        );

        // Assert
        await assert.rejects(outcome, PostgresTransactionAlreadyClosedError);
        assert.equal(controller.signal.aborted, true);
        assert.deepEqual(await storedIds(queryable), [1]);
      });
    },
  ),
);

void suite.each(savepointPaths, (path) =>
  suite(`a COMMIT of ${path.name} that Postgres has not answered`, () => {
    test('an abort waits for the answer: the transaction resolves once Postgres commits', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;
      using gate = await lockedGate(database);
      const observer = database.pool({ max: 1 });
      await observer.query(HELD_AT_COMMIT);
      const controller = new AbortController();
      const outcome = queryable.transaction(
        async (transaction) => {
          await transaction.query(HOLD_COMMIT, []);
          await transaction.query(insert, [1]);
          return 'committed';
        },
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      await heldBackend(observer, t.signal);

      // Act
      controller.abort(new Error('the caller left'));
      gate.dispose();

      // Assert
      assert.equal(await outcome, 'committed');
      assert.deepEqual(await storedIds(queryable), [1]);
    });

    test('the end of its session by the server rejects the transaction with the 57P01 of the COMMIT, which is transient', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      using _gate = await lockedGate(database);
      const observer = database.pool({ max: 1 });
      await observer.query(HELD_AT_COMMIT);
      const outcome = opened.queryable.transaction((transaction) =>
        transaction.query(HOLD_COMMIT, []),
      );
      outcome.catch(() => {});
      const pid = await heldBackend(observer, t.signal);

      // Act
      await observer.query('SELECT pg_terminate_backend($1)', [pid]);

      // Assert
      await assert.rejects(untilAborted(outcome, t.signal), {
        name: 'PostgresError',
        sqlState: '57P01',
        isTransient: true,
      });
    });

    test('the end of its session by the server, after an abort, rejects the transaction with the 57P01 of the COMMIT and not with the reason, since nobody knows whether the rows are stored', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      using _gate = await lockedGate(database);
      const observer = database.pool({ max: 1 });
      await observer.query(HELD_AT_COMMIT);
      const controller = new AbortController();
      const outcome = opened.queryable.transaction(
        (transaction) => transaction.query(HOLD_COMMIT, []),
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      const pid = await heldBackend(observer, t.signal);
      controller.abort(new Error('the caller left'));

      // Act
      await observer.query('SELECT pg_terminate_backend($1)', [pid]);

      // Assert
      await assert.rejects(untilAborted(outcome, t.signal), {
        name: 'PostgresError',
        sqlState: '57P01',
      });
    });

    test('an abort rejects with the reason when a cancel stops the COMMIT, and the next call runs outside the transaction and is stored', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using opened = await openMessages(path, database);
      const { queryable } = opened;
      using _gate = await lockedGate(database);
      const observer = database.pool({ max: 1 });
      await observer.query(HELD_AT_COMMIT);
      const controller = new AbortController();
      const reason = new Error('the caller left');
      const outcome = queryable.transaction(
        async (transaction) => {
          await transaction.query(HOLD_COMMIT, []);
          await transaction.query(insert, [1]);
        },
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      const pid = await heldBackend(observer, t.signal);

      // Act
      controller.abort(reason);
      await observer.query('SELECT pg_cancel_backend($1)', [pid]);

      // Assert
      await assert.rejects(
        untilAborted(outcome, t.signal),
        (error) => error === reason,
      );
      await queryable.query(insert, [100]);
      assert.deepEqual(await storedIds(queryable), [100]);
    });
  }),
);

void suite.each(savepointPaths.slice(2), (path) =>
  suite(
    `a COMMIT of ${path.name} in the flight of a statement that its work left`,
    () => {
      test('rejects the transaction with the 57P01 and not with the reason, when the server ends the session during that statement, after an abort', async (t) => {
        // Arrange
        await using database = await new Postgres({
          environment: process.env,
        }).database();
        await using opened = await openMessages(path, database);
        using _gate = await lockedGate(database);
        const observer = database.pool({ max: 1 });
        const controller = new AbortController();
        const outcome = opened.queryable.transaction(
          async (transaction) => {
            void transaction.query(GOES_ON_AFTER_A_CANCEL, []);
          },
          { signal: controller.signal },
        );
        outcome.catch(() => {});
        const pid = await heldBackend(observer, t.signal);
        controller.abort(new Error('the caller left'));

        // Act
        await observer.query('SELECT pg_terminate_backend($1)', [pid]);

        // Assert
        await assert.rejects(untilAborted(outcome, t.signal), {
          name: 'PostgresError',
          sqlState: '57P01',
        });
      });
    },
  ),
);

void test.each(savepointPaths, (path) =>
  test(`a transaction of ${path.name} whose work sends a ROLLBACK TO SAVEPOINT and a statement that fails at once, and then undoes that failure, commits`, async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using opened = await openMessages(path, database);
    const { queryable } = opened;

    // Act
    await queryable.transaction(async (transaction) => {
      await transaction.query(insert, [1]);
      await transaction.query('SAVEPOINT s', []);
      await Promise.allSettled([
        transaction.query('ROLLBACK TO s', []),
        transaction.query('SELECT 1/0', []),
      ]);
      await transaction.query('ROLLBACK TO s', []);
    });

    // Assert
    assert.deepEqual(await storedIds(queryable), [1]);
  }),
);

/** The question of the package whether the transaction is open. */
const QUESTION = 'SAVEPOINT zukhruf_end; RELEASE zukhruf_end';

void suite.each([poolOfPostgresJs, ...savepointPaths.slice(2)], (path) =>
  suite(`a cancel that stops the question of ${path.name} at the end`, () => {
    void test.each(
      [
        {
          when: 'the work ended the transaction itself',
          text: 'ROLLBACK; COPY messages TO STDOUT',
          error: { name: 'PostgresTransactionAlreadyClosedError' },
        },
        {
          when: 'the transaction is open, which the cancel aborts',
          text: 'SELECT 1',
          error: { name: 'PostgresError', sqlState: '25P02' },
        },
      ],
      ({ when, text, error }) =>
        test(`makes the transaction reject with ${error.name} when ${when}, although Postgres answers its COMMIT`, async () => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          // A statement as long as the question, which fails as after a cancel.
          await using relay = await relayTo(database, (chunk) => {
            const at = chunk.indexOf(QUESTION);
            if (at !== -1)
              chunk.write('SELECT cancelled()'.padEnd(QUESTION.length), at);
            return false;
          });
          await using opened = await openMessages(path, database, relay.at);
          const { queryable } = opened;
          await queryable.query(
            "CREATE FUNCTION cancelled() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE = '57014'; END $$",
            [],
          );

          // Act
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            await transaction.query(text, []);
          });

          // Assert
          await assert.rejects(outcome, error);
          assert.deepEqual(await storedIds(queryable), []);
        }),
    );
  }),
);

void suite.each(savepointPaths.slice(1), (path) =>
  suite(
    `a call on the connection of ${path.name} itself, while its transaction runs`,
    () => {
      void test.each(
        [
          { text: 'COMMIT', stored: [1] },
          { text: 'ROLLBACK', stored: [] },
        ],
        ({ text, stored }) =>
          test(`that sends ${text} makes the transaction reject with PostgresTransactionAlreadyClosedError`, async () => {
            // Arrange
            await using database = await new Postgres({
              environment: process.env,
            }).database();
            await using opened = await openMessages(path, database);
            const { queryable } = opened;

            // Act
            const outcome = queryable.transaction(async (transaction) => {
              await transaction.query(insert, [1]);
              await queryable.query(text, []);
            });

            // Assert
            await assert.rejects(
              outcome,
              PostgresTransactionAlreadyClosedError,
            );
            assert.deepEqual(await storedIds(queryable), stored);
          }),
      );
    },
  ),
);

void suite.each(savepointPaths.slice(0, 2), (path) =>
  suite(`a cancel of ${path.name} that lands late`, () => {
    void test.each(
      [
        {
          end: 'rejects',
          signals: (signal: AbortSignal) => ({
            transaction: { signal },
            statement: {},
          }),
          stored: [100],
        },
        {
          end: 'commits',
          signals: (signal: AbortSignal) => ({
            transaction: {},
            statement: { signal },
          }),
          stored: [1, 100],
        },
      ],
      ({ end, signals, stored }) =>
        test(`a transaction ${end} only after a cancel of its statement landed, also when the statement ended before`, async (t) => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          using cancels = await heldCancels(database);
          await using opened = await openMessages(path, database);
          using _heldCancels = cancels;
          const { queryable } = opened;
          using gate = await lockedGate(database);
          const observer = database.pool({ max: 1 });
          const controller = new AbortController();
          const { transaction: outer, statement } = signals(controller.signal);
          const outcome = queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            await Promise.allSettled([
              transaction.query('SELECT id FROM gate', [], statement),
            ]);
          }, outer);
          const landedAtTheEnd = Promise.allSettled([outcome]).then(() =>
            observer.query('SELECT backend FROM landed'),
          );
          const pid = await heldBackend(observer, t.signal);
          controller.abort(new Error('the caller left'));
          await heldCancel(observer, t.signal);

          // Act: the statement ends, and then its cancel lands.
          gate.dispose();
          await idleBackend(observer, pid, t.signal);
          cancels.dispose();

          // Assert
          assert.deepEqual(
            (await untilAborted(landedAtTheEnd, t.signal)).rows,
            [{ backend: pid }],
          );
          await queryable.query(insert, [100]);
          assert.deepEqual(await storedIds(queryable), stored);
        }),
    );

    void test.each(
      [
        {
          aborted: 'the transaction',
          signals: (signal: AbortSignal) => ({
            transaction: { signal },
            statement: {},
          }),
          rest: async (statement: Promise<unknown>) => {
            await Promise.allSettled([statement]);
          },
          rejects: { message: 'the caller left' },
        },
        {
          aborted: 'one statement, whose failure the work catches',
          signals: (signal: AbortSignal) => ({
            transaction: {},
            statement: { signal },
          }),
          rest: async (statement: Promise<unknown>) => {
            await Promise.allSettled([statement]);
          },
          rejects: {
            name: 'PostgresConnectionClosedError',
            message:
              'The connection was closed, because a cancel of its statement got no answer in 5000 ms.',
          },
        },
        {
          aborted: 'one statement, whose failure the work does not catch',
          signals: (signal: AbortSignal) => ({
            transaction: {},
            statement: { signal },
          }),
          rest: async (statement: Promise<unknown>) => {
            await statement;
          },
          rejects: { message: 'the caller left' },
        },
        {
          aborted: 'one statement, after which the work throws its own error',
          signals: (signal: AbortSignal) => ({
            transaction: {},
            statement: { signal },
          }),
          rest: async (statement: Promise<unknown>) => {
            await Promise.allSettled([statement]);
            throw new Error('out of stock');
          },
          rejects: { message: 'out of stock' },
        },
      ],
      ({ aborted, signals, rest, rejects }) =>
        test(`an abort of ${aborted}, whose cancel gets no answer, rejects the transaction after 5 seconds, closes its connection and stores nothing`, async (t) => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          using cancels = await heldCancels(database);
          await using opened = await openMessages(path, database);
          using _heldCancels = cancels;
          using gate = await lockedGate(database);
          const observer = database.pool({ max: 1 });
          const controller = new AbortController();
          const { transaction: outer, statement } = signals(controller.signal);
          const outcome = opened.queryable.transaction(async (transaction) => {
            await transaction.query(insert, [1]);
            await rest(transaction.query('SELECT id FROM gate', [], statement));
          }, outer);
          outcome.catch(() => {});
          const pid = await heldBackend(observer, t.signal);
          const start = performance.now();
          controller.abort(new Error('the caller left'));
          await heldCancel(observer, t.signal);

          // Act
          gate.dispose();

          // Assert
          await assert.rejects(untilAborted(outcome, t.signal), rejects);
          // A timer counts whole milliseconds, so it can end less than one early.
          assert.ok(performance.now() - start > 4_999);
          await noBackend(observer, pid, t.signal);
          const { rows } = await observer.query('SELECT id FROM messages');
          assert.deepEqual(rows, []);
        }),
    );
  }),
);

test('after a cancel that got no answer closed a connection of NodePostgresQueryable.reserve(), a call on it rejects with that cause', async (t) => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  using cancels = await heldCancels(database);
  await using opened = await onReserved(
    nodePostgresAdapter.open(database, database, 2),
  );
  using _heldCancels = cancels;
  using gate = await lockedGate(database);
  const observer = database.pool({ max: 1 });
  const controller = new AbortController();
  const outcome = opened.queryable.transaction((transaction) =>
    transaction.query('SELECT id FROM gate', [], { signal: controller.signal }),
  );
  outcome.catch(() => {});
  await heldBackend(observer, t.signal);
  controller.abort(new Error('the caller left'));
  await heldCancel(observer, t.signal);
  gate.dispose();
  await untilAborted(Promise.allSettled([outcome]), t.signal);

  // Act
  const call = opened.queryable.query('SELECT 1', []);

  // Assert
  await assert.rejects(call, {
    name: 'PostgresConnectionClosedError',
    message:
      'The connection was closed, because a cancel of its statement got no answer in 5000 ms.',
  });
});

test('destroy of a connection of NodePostgresQueryable.reserve() whose transaction waits for a cancel that gets no answer rejects the transaction before the 5 seconds pass', async (t) => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  using cancels = await heldCancels(database);
  await using opened = nodePostgresAdapter.open(database, database, 2);
  await using connection = await opened.queryable.reserve();
  using _heldCancels = cancels;
  using gate = await lockedGate(database);
  const observer = database.pool({ max: 1 });
  const controller = new AbortController();
  const outcome = connection.transaction((transaction) =>
    transaction.query('SELECT id FROM gate', [], { signal: controller.signal }),
  );
  outcome.catch(() => {});
  await heldBackend(observer, t.signal);
  // Ends before the 5 seconds of the package, so a wait that lasts them is red.
  // Goes when the class takes its clock (#11409).
  using limit = timeout(5_000, { clock: globalThis });
  controller.abort(new Error('the caller left'));
  await heldCancel(observer, t.signal);
  gate.dispose();
  // The server gives this lock once the ROLLBACK ran.
  await untilAborted(
    observer.query('BEGIN; LOCK TABLE gate; COMMIT'),
    t.signal,
  );

  // Act
  connection.destroy();

  // Assert
  await assert.rejects(untilAborted(outcome, limit.signal), {
    name: 'PostgresConnectionClosedError',
    message: 'The borrower destroyed the connection.',
  });
});

interface Relay extends AsyncDisposable {
  readonly at: Connection;
  /** The sockets of the clients, in the order that they connected. */
  readonly clients: readonly Socket[];
}

/** A proxy to Postgres that drops each chunk that `keeps` takes. */
async function relayTo(
  database: PostgresDatabase,
  keeps: (chunk: Buffer) => boolean,
): Promise<Relay> {
  const clients: Socket[] = [];
  const proxy = createServer((client) => {
    clients.push(client);
    const upstream = new Socket().connect(database.port, database.host);
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.on('close', () => {
      upstream.destroy();
    });
    upstream.pipe(client);
    client.on('data', (chunk: Buffer) => {
      if (!keeps(chunk)) upstream.write(chunk);
    });
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  return {
    at: { host: '127.0.0.1', port: boundAddress(proxy).port },
    clients,
    [Symbol.asyncDispose]: () => proxy[Symbol.asyncDispose](),
  };
}

const LOST_FIELDS = 'SFATAL\0C08P01\0Mserver conn crashed?\0\0';
/** The ErrorResponse that PgBouncer sends to its client when it loses the server (`send_pooler_error`, src/proto.c). */
const SERVER_LOST = Buffer.from([
  ...Buffer.from('E'),
  ...[0, 0, 0, LOST_FIELDS.length + 4],
  ...Buffer.from(LOST_FIELDS),
]);

/** A proxy to Postgres that drops each ROLLBACK, and tells when the first one came. */
async function relayWithoutRollback(
  database: PostgresDatabase,
): Promise<Relay & { readonly kept: Latch }> {
  const kept = new Latch();
  const relay = await relayTo(database, (chunk) => {
    const isRollback = chunk.includes('ROLLBACK');
    if (isRollback) kept.open();
    return isRollback;
  });
  return { ...relay, kept };
}

/** How the connection of a transaction ends, when its borrower does not end it, and what a later call says when that was during the ROLLBACK. */
const ends = [
  {
    ends: 'Postgres ended with an error',
    end: async (observer: Observer, pid: unknown) => {
      await observer.query('SELECT pg_terminate_backend($1)', [pid]);
    },
    afterRollback: 'The connection was destroyed, because its ROLLBACK failed.',
  },
  {
    ends: 'the network reset',
    end: async (_observer: Observer, _pid: unknown, client?: Socket) => {
      client?.resetAndDestroy();
    },
    afterRollback: 'The server or the network ended the connection.',
  },
  {
    ends: 'closed with no error, as after a crash of its backend',
    end: async (_observer: Observer, _pid: unknown, client?: Socket) => {
      client?.end();
    },
    afterRollback: 'The server or the network ended the connection.',
  },
] as const;

void suite.each(ends, ({ ends: ended, end, afterRollback }) =>
  suite(`NodePostgresQueryable.reserve(), whose connection ${ended}`, () => {
    test('while its transaction waits for a cancel that gets no answer: the transaction rejects with the error that the work threw, and a later call with PostgresConnectionClosedError', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      using cancels = await heldCancels(database);
      await using relay = await relayTo(database, () => false);
      await using opened = await onReserved(
        nodePostgresAdapter.open(database, relay.at, 2),
      );
      const { queryable } = opened;
      using _heldCancels = cancels;
      using gate = await lockedGate(database);
      const observer = database.pool({ max: 1 });
      const controller = new AbortController();
      const reason = new Error('out of stock');
      const outcome = queryable.transaction(async (transaction) => {
        await Promise.allSettled([
          transaction.query('SELECT id FROM gate', [], {
            signal: controller.signal,
          }),
        ]);
        throw reason;
      });
      outcome.catch(() => {});
      const pid = await heldBackend(observer, t.signal);
      // Ends before the 5 seconds of the package, so a wait that lasts them is red.
      // Goes when the class takes its clock (#11409).
      using limit = timeout(5_000, { clock: globalThis });
      controller.abort(new Error('the caller left'));
      await heldCancel(observer, t.signal);
      gate.dispose();
      // The server gives this lock once the ROLLBACK ran.
      await untilAborted(
        observer.query('BEGIN; LOCK TABLE gate; COMMIT'),
        t.signal,
      );

      // Act
      await end(observer, pid, relay.clients[0]);

      // Assert
      await assert.rejects(
        untilAborted(outcome, limit.signal),
        (error) => error === reason,
      );
      await assert.rejects(queryable.query('SELECT 1', []), {
        name: 'PostgresConnectionClosedError',
        message: 'The server or the network ended the connection.',
      });
    });

    test('while the ROLLBACK of its transaction is on its way: the transaction rejects with the error that the work threw, and a later call with PostgresConnectionClosedError', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using relay = await relayWithoutRollback(database);
      await using opened = await onReserved(
        nodePostgresAdapter.open(database, relay.at, 1),
      );
      const { queryable } = opened;
      const [row] = await queryable.query('SELECT pg_backend_pid() AS pid', []);
      const reason = new Error('out of stock');
      const outcome = queryable.transaction(async () => {
        throw reason;
      });
      outcome.catch(() => {});
      await untilAborted(relay.kept.wait(), t.signal);

      // Act
      await end(database.pool({ max: 1 }), row?.['pid'], relay.clients[0]);

      // Assert
      await assert.rejects(
        untilAborted(outcome, t.signal),
        (error) => error === reason,
      );
      await assert.rejects(queryable.query('SELECT 1', []), {
        name: 'PostgresConnectionClosedError',
        message: afterRollback,
      });
    });
  }),
);

test('a cut of the connection of NodePostgresQueryable.reserve() while Postgres runs the COMMIT rejects the transaction with PostgresConnectionClosedError, and Postgres still stores the rows', async (t) => {
  // Arrange: a pool of one, so that each call of the pool waits for the one before.
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const observer = database.pool({ max: 1 });
  await observer.query('CREATE TABLE messages (id int PRIMARY KEY)');
  await observer.query(HELD_AT_COMMIT);
  await using relay = await relayTo(database, () => false);
  await using opened = nodePostgresAdapter.open(database, relay.at, 1);
  await using connection = await opened.queryable.reserve();
  using gate = await lockedGate(database);
  const outcome = connection.transaction(async (transaction) => {
    await transaction.query(insert, [1]);
    await transaction.query(HOLD_COMMIT, []);
  });
  outcome.catch(() => {});
  const pid = await heldBackend(observer, t.signal);

  // Act
  relay.clients[0]?.resetAndDestroy();

  // Assert
  await assert.rejects(untilAborted(outcome, t.signal), {
    name: 'PostgresConnectionClosedError',
    message: 'The server or the network ended the connection.',
  });
  connection.release();
  await opened.queryable.query('SELECT 1', []);
  gate.dispose();
  await noBackend(observer, pid, t.signal);
  const { rows } = await observer.query('SELECT id FROM messages');
  assert.deepEqual(rows, [{ id: 1 }]);
});

void suite.each(savepointPaths, (path) =>
  suite(`the connection of a transaction of ${path.name}`, () => {
    test('that is cut while Postgres runs the COMMIT, after an abort, rejects the transaction with PostgresConnectionClosedError and not with the reason, since Postgres stores the rows', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      const observer = database.pool({ max: 1 });
      await observer.query(HELD_AT_COMMIT);
      await using relay = await relayTo(database, () => false);
      await using opened = await openMessages(path, database, relay.at);
      using gate = await lockedGate(database);
      const controller = new AbortController();
      const outcome = opened.queryable.transaction(
        async (transaction) => {
          await transaction.query(insert, [1]);
          await transaction.query(HOLD_COMMIT, []);
        },
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      const pid = await heldBackend(observer, t.signal);
      controller.abort(new Error('the caller left'));

      // Act
      relay.clients[0]?.resetAndDestroy();

      // Assert
      await assert.rejects(untilAborted(outcome, t.signal), {
        name: 'PostgresConnectionClosedError',
      });
      gate.dispose();
      await noBackend(observer, pid, t.signal);
      const { rows } = await observer.query('SELECT id FROM messages');
      assert.deepEqual(rows, [{ id: 1 }]);
    });

    test('that a pooler ends with its own 08P01 while the COMMIT is on its way, after an abort, rejects the transaction with that error and not with the reason, since Postgres can still store the rows', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      const sent = new Latch();
      await using relay = await relayTo(database, (chunk) => {
        const isCommit = chunk.includes('COMMIT');
        if (isCommit) sent.open();
        return isCommit;
      });
      await using opened = await openMessages(path, database, relay.at);
      const controller = new AbortController();
      const outcome = opened.queryable.transaction(
        (transaction) => transaction.query(insert, [1]),
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      await untilAborted(sent.wait(), t.signal);
      controller.abort(new Error('the caller left'));

      // Act
      relay.clients[0]?.end(SERVER_LOST);

      // Assert
      await assert.rejects(untilAborted(outcome, t.signal), {
        name: 'PostgresError',
        sqlState: '08P01',
        message: 'server conn crashed?',
      });
    });

    test('that is cut during the ROLLBACK after a COMMIT that Postgres refused, after an abort, rejects the transaction with the reason', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using relay = await relayWithoutRollback(database);
      await using opened = await openMessages(path, database, relay.at);
      await database.pool({ max: 1 }).query(REFUSED_AT_COMMIT);
      const controller = new AbortController();
      const reason = new Error('the caller left');
      const outcome = opened.queryable.transaction(
        (transaction) => transaction.query(insert, [1]),
        { signal: controller.signal },
      );
      outcome.catch(() => {});
      await untilAborted(relay.kept.wait(), t.signal);
      controller.abort(reason);

      // Act
      relay.clients[0]?.resetAndDestroy();

      // Assert
      await assert.rejects(
        untilAborted(outcome, t.signal),
        (error) => error === reason,
      );
    });

    test('that is cut during the ROLLBACK of a work that threw rejects the transaction with the error of the work', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using relay = await relayWithoutRollback(database);
      await using opened = await openMessages(path, database, relay.at);
      const reason = new Error('out of stock');
      const outcome = opened.queryable.transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        throw reason;
      });
      outcome.catch(() => {});
      await untilAborted(relay.kept.wait(), t.signal);

      // Act
      relay.clients[0]?.resetAndDestroy();

      // Assert
      await assert.rejects(
        untilAborted(outcome, t.signal),
        (error) => error === reason,
      );
    });
  }),
);

void suite.each(adapters, (adapter) =>
  suite(`a connection of ${adapter.name}.reserve()`, () => {
    test.each(
      [
        { ends: 'destroys', end: (lent: PostgresConnection) => lent.destroy() },
        { ends: 'releases', end: (lent: PostgresConnection) => lent.release() },
      ],
      ({ ends: endsIt, end }) =>
        test(`that its borrower ${endsIt} during the ROLLBACK after a COMMIT that Postgres refused rejects the transaction with the error of the COMMIT`, async (t) => {
          // Arrange
          await using database = await new Postgres({
            environment: process.env,
          }).database();
          await using relay = await relayWithoutRollback(database);
          await using opened = adapter.open(database, relay.at, 1);
          await using connection = await opened.queryable.reserve();
          await connection.query(
            'CREATE TABLE messages (id int PRIMARY KEY)',
            [],
          );
          await connection.query(REFUSED_AT_COMMIT, []);
          const outcome = connection.transaction((transaction) =>
            transaction.query(insert, [1]),
          );
          outcome.catch(() => {});
          await untilAborted(relay.kept.wait(), t.signal);

          // Act
          end(connection);

          // Assert
          await assert.rejects(untilAborted(outcome, t.signal), {
            name: 'PostgresError',
            sqlState: '23514',
          });
        }),
    );

    test('rejects a statement at once with the reason of its abort, while Postgres still runs the statement, which goes on after the cancel', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      using gate = await lockedGate(database);
      await using opened = adapter.open(database, database, 2);
      await using connection = await opened.queryable.reserve();
      const controller = new AbortController();
      const reason = new Error('the caller left');
      const outcome = connection.query(GOES_ON_AFTER_A_CANCEL, [], {
        signal: controller.signal,
      });
      outcome.catch(() => {});
      await heldBackend(database.pool({ max: 1 }), t.signal);

      // Act
      controller.abort(reason);

      // Assert
      await assert.rejects(
        untilAborted(outcome, t.signal),
        (error) => error === reason,
      );
      gate.dispose();
    });

    test('that is cut while the work of a transaction waits for something else than a statement rejects the transaction with PostgresConnectionClosedError once a call finds it closed', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using relay = await relayTo(database, () => false);
      await using opened = adapter.open(database, relay.at, 1);
      await using connection = await opened.queryable.reserve();
      const begun = new Latch();
      const outcome = connection.transaction(async (transaction) => {
        await transaction.query('SELECT 1', []);
        begun.open();
        await new Latch().wait();
      });
      outcome.catch(() => {});
      await untilAborted(begun.wait(), t.signal);
      relay.clients[0]?.resetAndDestroy();

      // Act
      const call = connection.query('SELECT 1', []);

      // Assert
      await assert.rejects(call, PostgresConnectionClosedError);
      await assert.rejects(
        untilAborted(outcome, t.signal),
        PostgresConnectionClosedError,
      );
    });

    test('that is cut during the ROLLBACK of a work that threw aborts `ended`, although the transaction rejects with the error of the work', async (t) => {
      // Arrange
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      await using relay = await relayWithoutRollback(database);
      await using opened = adapter.open(database, relay.at, 1);
      await using connection = await opened.queryable.reserve();
      const reason = new Error('out of stock');
      const outcome = connection.transaction(async (transaction) => {
        await transaction.query('SELECT 1', []);
        throw reason;
      });
      outcome.catch(() => {});
      await untilAborted(relay.kept.wait(), t.signal);

      // Act
      relay.clients[0]?.resetAndDestroy();

      // Assert
      await assert.rejects(
        untilAborted(outcome, t.signal),
        (error) => error === reason,
      );
      assert.ok(
        connection.ended.reason instanceof PostgresConnectionClosedError,
      );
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

/** Holds a table that postgres.js cannot describe a statement over until the disposal, so that each later statement of that connection waits in the queue of postgres.js. */
async function lockedGate(
  database: PostgresDatabase,
): Promise<DisposableStack> {
  const pool = database.pool({ max: 1 });
  await pool.query('CREATE TABLE gate (id int)');
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query('LOCK TABLE gate IN ACCESS EXCLUSIVE MODE');
  const held = new DisposableStack();
  held.defer(() => {
    client.release(true);
  });
  return held;
}

test('PostgresJsQueryable: the failure of a statement that its own signal withdrew from the queue after the decision to commit, which nobody reads, is an unhandled rejection, and the other rows are stored', async () => {
  // Arrange: a worker, since node:test fails a test on any unhandled rejection of its own process.
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  await using opened = await openMessages(poolOfPostgresJs, database);
  using gate = await lockedGate(database);
  const { host, port, user, password } = database;
  await using worker = new Worker(
    `(async () => {
      const { parentPort, workerData } = require('node:worker_threads');
      const { setImmediate } = require('node:timers/promises');
      const { default: postgres } = await import(workerData.driver);
      const { PostgresJsQueryable } = await import(workerData.adapter);
      const sql = postgres({ ...workerData.connection, max: 1 });
      const controller = new AbortController();
      const insert = 'INSERT INTO messages (id) VALUES ($1)';
      const outcome = new PostgresJsQueryable(sql).transaction(async (transaction) => {
        await transaction.query(insert, [1]);
        void transaction.query('SELECT id FROM gate WHERE id = $1', [1]);
        void transaction.query(insert, [9], { signal: controller.signal });
        // The transaction decides at the next turn of the event loop.
        setImmediate().then(() => setImmediate()).then(() => {
          controller.abort(new Error('the caller left'));
          parentPort.postMessage('withdrawn');
        });
      });
      await outcome;
      await sql.end();
    })();`,
    {
      eval: true,
      workerData: {
        adapter: new URL('../postgres-js/index.ts', import.meta.url).href,
        driver: import.meta.resolve('postgres'),
        connection: {
          host,
          port,
          user,
          password,
          database: database.database,
        },
      },
    },
  );
  const exited = assert.rejects(once(worker, 'exit'), {
    message: 'the caller left',
  });
  await once(worker, 'message');

  // Act
  gate.dispose();

  // Assert
  await exited;
  assert.deepEqual(await storedIds(opened.queryable), [1]);
});

void suite('PostgresJsReservedQueryable over a reserved connection', () => {
  test('an abort of a transaction while Postgres holds its first statement cancels that statement, and rejects with the reason', async (t) => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 1);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    using _gate = await lockedGate(database);
    const observer = database.pool({ max: 1 });
    const controller = new AbortController();
    const reason = new Error('the caller left');

    // Act
    const outcome = queryable.transaction(
      (transaction) =>
        transaction.query('SELECT id FROM gate WHERE id = $1', [1]),
      { signal: controller.signal },
    );
    outcome.catch(() => {});
    await heldBackend(observer, t.signal);
    controller.abort(reason);

    // Assert: the gate is still locked.
    await assert.rejects(
      untilAborted(outcome, t.signal),
      (error) => error === reason,
    );
    assert.equal((await queryable.query('SELECT 1 AS one', [])).length, 1);
  });

  test('a transaction whose first statement its own signal withdrew from the queue runs the later statements in a transaction', async () => {
    // Arrange: the first call holds the queue of the connection.
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 1);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    await queryable.query('CREATE TABLE messages (id int PRIMARY KEY)', []);
    using gate = await lockedGate(database);
    const held = queryable.query('SELECT id FROM gate WHERE id = $1', [1]);
    const failure = new Error('the work failed');

    // Act
    const outcome = queryable.transaction(async (transaction) => {
      const { call, failure: left } = withdrawn(transaction, insert);
      await assert.rejects(call, (error) => error === left);
      gate.dispose();
      await transaction.query(insert, [2]);
      throw failure;
    });

    // Assert
    await assert.rejects(outcome, (error) => error === failure);
    assert.deepEqual([...(await held)], []);
    assert.deepEqual(await storedIds(queryable), []);
  });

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

  void test.each(
    [
      {
        sent: 'nothing',
        flights: 1,
        work: async () => {},
      },
      {
        sent: 'two statements that it left unawaited',
        flights: 1,
        work: async (transaction: PostgresQueryable) => {
          void transaction.query(insert, [1]);
          void transaction.query(insert, [2]);
        },
      },
      {
        sent: 'two statements without parameters that it left unawaited',
        flights: 1,
        work: async (transaction: PostgresQueryable) => {
          void transaction.query('INSERT INTO messages VALUES (1)', []);
          void transaction.query('INSERT INTO messages VALUES (2)', []);
        },
      },
      {
        sent: 'three statements at once, which it awaited',
        flights: 2,
        work: async (transaction: PostgresQueryable) => {
          await Promise.all([
            transaction.query(insert, [1]),
            transaction.query(insert, [2]),
            transaction.query(insert, [3]),
          ]);
        },
      },
    ],
    ({ sent, flights, work }) =>
      test(`a transaction whose work sends ${sent} takes as many flights as with a BEGIN that Postgres cannot refuse: ${flights}`, async () => {
        // Arrange
        await using database = await new Postgres({
          environment: process.env,
        }).database();
        const wire = new Wire();
        await using proxy = createServer((client) =>
          wire.relay(client, database),
        ).listen(0, '127.0.0.1');
        await once(proxy, 'listening');
        await using sql = postgresJs(
          database,
          { host: '127.0.0.1', port: boundAddress(proxy).port },
          1,
        );
        await using reserved = await sql.reserve();
        const queryable = new PostgresJsReservedQueryable(reserved);
        await queryable.query('CREATE TABLE messages (id int)', []);
        await queryable.transaction(work);

        // Act: the connection is warm.
        await queryable.transaction(work);

        // Assert
        assert.equal(wire.transactions().at(-1)?.flights, flights);
      }),
  );

  test('a transaction after a DISCARD ALL of the host, which drops the prepared statements of the session, commits', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    await using sql = postgresJs(database, database, 1);
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    await queryable.query('CREATE TABLE messages (id int)', []);
    await queryable.transaction((transaction) =>
      transaction.query(insert, [1]),
    );
    await queryable.query('DISCARD ALL', []);

    // Act: a text that is new to the session.
    await queryable.transaction((transaction) =>
      transaction.query('INSERT INTO messages (id) VALUES ($1 + 1)', [1]),
    );

    // Assert
    assert.deepEqual(await storedIds(queryable), [1, 2]);
  });

  void test.each(
    [
      {
        undone: 'in a first text that also made its savepoint',
        work: async (transaction: PostgresQueryable) => {
          await Promise.allSettled([
            transaction.query('SAVEPOINT s; SELECT 1/0', []),
          ]);
          await transaction.query('ROLLBACK TO s', []);
        },
      },
      {
        undone: 'in statements that it sent at once',
        work: async (transaction: PostgresQueryable) => {
          await Promise.allSettled([
            transaction.query('SAVEPOINT s', []),
            transaction.query('SELECT 1/0', []),
            transaction.query('/* undo */ ROLLBACK TO s', []),
          ]);
        },
      },
    ],
    ({ undone, work }) =>
      test(`a transaction whose work undoes a failure with ROLLBACK TO SAVEPOINT ${undone} commits`, async () => {
        // Arrange
        await using database = await new Postgres({
          environment: process.env,
        }).database();
        await using sql = postgresJs(database, database, 1);
        await using reserved = await sql.reserve();
        const queryable = new PostgresJsReservedQueryable(reserved);
        await queryable.query('CREATE TABLE messages (id int)', []);

        // Act
        await queryable.transaction(async (transaction) => {
          await work(transaction);
          await transaction.query(insert, [1]);
        });

        // Assert
        assert.deepEqual(await storedIds(queryable), [1]);
      }),
  );

  void test.each(
    [
      {
        place: 'as its first statement',
        before: async () => {},
        stored: [],
      },
      {
        place: 'after another statement',
        before: (transaction: PostgresQueryable) =>
          transaction.query(insert, [1]),
        stored: [1],
      },
    ],
    ({ place, before, stored }) =>
      test(`a transaction whose work sends a COPY ${place} gives the stream of postgres.js, and commits`, async () => {
        // Arrange
        await using database = await new Postgres({
          environment: process.env,
        }).database();
        await using sql = postgresJs(database, database, 1);
        await using reserved = await sql.reserve();
        const queryable = new PostgresJsReservedQueryable(reserved);
        await queryable.query('CREATE TABLE messages (id int)', []);

        // Act
        const copied = await queryable.transaction(async (transaction) => {
          await before(transaction);
          const answer: unknown = await transaction.query(
            'COPY (SELECT 7) TO STDOUT',
            [],
          );
          assert.ok(answer instanceof Readable);
          return Array.fromAsync(answer, String);
        });

        // Assert
        assert.deepEqual(copied, ['7\n']);
        assert.deepEqual(await storedIds(queryable), stored);
      }),
  );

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

    // Assert: BEGIN and the first INSERT, then the last two and COMMIT. The first INSERT runs only in a transaction, and Postgres says before the COMMIT whether it is open.
    assert.deepEqual(wire.transactions(), [
      {
        texts: [
          'SAVEPOINT zukhruf_begun',
          'RELEASE zukhruf_begun',
          insert,
          insert,
          insert,
          'SAVEPOINT zukhruf_end; RELEASE zukhruf_end',
        ],
        flights: 2,
      },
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

  test('a transaction whose work threw before it sent anything sends no ROLLBACK, which Postgres would answer with a notice', async () => {
    // Arrange
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    const notices: unknown[] = [];
    await using sql = postgres({
      host: database.host,
      port: database.port,
      user: database.user,
      password: database.password,
      database: database.database,
      max: 1,
      onnotice: (notice) => {
        notices.push(notice);
      },
    });
    await using reserved = await sql.reserve();
    const queryable = new PostgresJsReservedQueryable(reserved);
    const failure = new Error('the work failed');

    // Act
    const outcome = queryable.transaction(async () => {
      throw failure;
    });

    // Assert
    await assert.rejects(outcome, (error) => error === failure);
    await queryable.query('SELECT 1', []);
    assert.deepEqual(notices, []);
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
        // Arrange
        await using database = await new Postgres({
          environment: process.env,
        }).database();
        await using sql = postgresJs(database, database, 1);
        await using reserved = await sql.reserve();
        const queryable = new PostgresJsReservedQueryable(reserved);
        await queryable.query('CREATE TABLE messages (id int)', []);

        // Act
        const outcome = queryable.transaction(
          (transaction) => transaction.query(text, [1]),
          unknownLevel,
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
