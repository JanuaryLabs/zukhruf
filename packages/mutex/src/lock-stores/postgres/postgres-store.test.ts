import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import pg from 'pg';

import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres, postgresPool } from '@zukhruf/testing/postgres';

import { Mutex } from '../../index.ts';
import { uniqueKey } from '../../testing/contract/keys.ts';
import { PostgresStore } from './index.ts';

/**
 * Each test is a design error that the review of PostgresStore found, or a
 * rule of its database (ADR 0048, ADR 0049). The name of the test says what
 * the wrong design broke.
 */

const heartbeatInterval = 200;

/** A store over a database of `pool`, which makes its objects at its first operation unless `migrate` is false. */
const storeOver = (
  pool: pg.Pool,
  database: { readonly schema: string; readonly migrate?: boolean },
) =>
  new PostgresStore(
    new PostgresDatabase(new NodePostgresQueryable(pool), database),
    { heartbeatInterval, clock: globalThis },
  );

test('the first acquire over the sequence that a host made by hand keeps its value, so the next token is larger than every token that it gave', async () => {
  // Arrange: the DDL that the store page told a host to run before #6875,
  // and tokens up to 41 that the sequence gave. The sequence has no ledger
  // row, so it is stale.
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();
  await pool.query(
    'CREATE SEQUENCE public.zukhruf_mutex_tokens AS bigint CACHE 1',
  );
  await pool.query("SELECT setval('public.zukhruf_mutex_tokens', 41)");
  await assert.rejects(
    storeOver(pool, { schema: 'public', migrate: false }).acquire(
      'report:daily',
    ),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        {
          name: 'public.zukhruf_mutex_tokens',
          kind: 'sequence',
          drift: 'stale',
        },
      ]);
      return true;
    },
  );

  // Act
  const token = await new Mutex(storeOver(pool, { schema: 'public' })).acquire(
    'report:daily',
    async (lease) => lease.token,
  );

  // Assert
  assert.equal(token.value, 42n);
});

test('a role with USAGE on the schema and the sequence, and SELECT on the ledger, can acquire on a database built with migrate: false', async () => {
  // Arrange: the owner provisioned the store at deploy with one isHeld; the
  // role of the app may use it, and create nothing.
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  await storeOver(database.pool(), { schema: 'public' }).isHeld('report:daily');
  const role = `mutex_app_${randomUUID().replaceAll('-', '')}`;
  const owner = new pg.Client({
    connectionString: database.connectionString,
  });
  await owner.connect();
  try {
    await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD 'app'`);
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await owner.query(
      `GRANT USAGE ON SEQUENCE public.zukhruf_mutex_tokens TO ${role}`,
    );
    await owner.query(`GRANT SELECT ON public.zukhruf_schema_drift TO ${role}`);
    const asApp = new URL(database.connectionString);
    asApp.username = role;
    asApp.password = 'app';
    await using app = postgresPool({
      connectionString: asApp.toString(),
    });

    // Act
    const token = await new Mutex(
      storeOver(app.pool, { schema: 'public', migrate: false }),
    ).acquire('report:daily', async (lease) => lease.token);

    // Assert
    assert.equal(token.value, 1n);
  } finally {
    // A role belongs to the server, not to the database of the test.
    await owner.query(`DROP OWNED BY ${role}`);
    await owner.query(`DROP ROLE ${role}`);
    await owner.end();
  }
});

test('on a pool of max 2, a held key and a second caller of that key that waits in this process leave one client free, so isHeld answers at once', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  // A borrow that finds no free client rejects, so a store that takes a
  // second client fails the test instead of waiting forever.
  const pool = database.pool({ max: 2, connectionTimeoutMillis: 5_000 });
  const store = storeOver(pool, { schema: 'public' });
  const key = uniqueKey();
  const held = await store.acquire(key);
  const waiting = store.acquire(key);
  try {
    // Act
    const answer = await store.isHeld(key);

    // Assert
    assert.equal(answer, true);
    assert.equal(
      pool.waitingCount,
      0,
      'No caller may wait for a client of the pool',
    );
  } finally {
    await held[Symbol.asyncDispose]();
    await (await waiting)[Symbol.asyncDispose]();
  }
});

test(
  'a cancelled acquire that waits on the server ends its connection, so the server no longer lists the waiting backend',
  { todo: '#9384' },
  async (t) => {
    // Arrange: another store holds the key, and the waiter's connection waits for it on the server.
    await using database = await new Postgres({
      environment: process.env,
    }).database();
    const pool = database.pool();
    const key = uniqueKey();
    await using _held = await storeOver(pool, { schema: 'public' }).acquire(
      key,
    );
    const cancel = new AbortController();
    const reason = new Error('cancelled');
    const waiting = storeOver(database.pool(), { schema: 'public' })
      .acquire(key, { signal: cancel.signal })
      .then(
        () => assert.fail('The waiter must not get the held key'),
        (error: unknown) => error,
      );
    const waiter = await waitFor(
      async () => {
        const { rows } = await pool.query<{ pid: number }>(
          `SELECT pid FROM pg_catalog.pg_stat_activity
         WHERE datname = pg_catalog.current_database() AND wait_event_type = 'Lock'`,
        );
        const [row] = rows;
        assert.ok(row, 'No session waits for a lock.');
        return row.pid;
      },
      { interval: 10, signal: t.signal },
    );

    // Act
    cancel.abort(reason);

    // Assert
    assert.equal(await waiting, reason);
    await waitFor(
      async () => {
        const { rows } = await pool.query(
          'SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1',
          [waiter],
        );
        assert.deepEqual(
          rows,
          [],
          `The server still lists the backend ${waiter} of the cancelled waiter`,
        );
      },
      { interval: 10, signal: t.signal },
    );
  },
);
