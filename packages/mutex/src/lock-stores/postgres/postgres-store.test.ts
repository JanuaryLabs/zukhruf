import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import pg from 'pg';

import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres, postgresPool } from '@zukhruf/testing/postgres';

import { Modes, Mutex } from '../../index.ts';
import { uniqueKey } from '../../testing/contract/keys.ts';
import type { Subject } from '../../testing/contract/subject.ts';
import { hold } from '../../testing/hold.ts';
import { subject as postgresSubject } from '../../testing/subjects/postgres.ts';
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
    new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), database),
    { heartbeatInterval, clock: globalThis },
  );

/** The relations of the schemas, as `<schema>.<name>`, in name order. */
async function relationsIn(pool: pg.Pool, schemas: readonly string[]) {
  const { rows } = await pool.query<{ name: string }>(
    `SELECT n.nspname || '.' || c.relname AS name
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($1) ORDER BY name`,
    [schemas],
  );
  return rows.map(({ name }) => name);
}

/** The backends of the server that hold a granted advisory lock of the database, by lock number. */
async function advisoryHolders(pool: pg.Pool) {
  const { rows } = await pool.query<{ lock: string; pid: number }>(
    `SELECT ((classid::bigint << 32) | objid::bigint)::text AS lock, pid
     FROM pg_catalog.pg_locks
     WHERE locktype = 'advisory' AND granted AND objsubid = 1
       AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())`,
  );
  return rows;
}

test('the first acquire on a database built with migrate: false where nothing was made throws SchemaDriftError that names the sequence as missing, and makes nothing', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();
  const store = storeOver(pool, { schema: 'public', migrate: false });

  // Act
  const acquiring = store.acquire('report:daily');

  // Assert
  await assert.rejects(acquiring, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      {
        name: 'public.zukhruf_mutex_tokens',
        kind: 'sequence',
        drift: 'missing',
      },
    ]);
    return true;
  });
  assert.deepEqual(await relationsIn(pool, ['public']), []);
});

test('the first acquire on a fresh database makes the sequence and its ledger, and a store over another database object of the same server database finds them and mints the next token', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();

  // Act
  const first = await new Mutex(storeOver(pool, { schema: 'public' })).acquire(
    'report:daily',
    async (lease) => lease.token,
  );
  const second = await new Mutex(
    storeOver(database.pool(), { schema: 'public' }),
  ).acquire('report:daily', async (lease) => lease.token);

  // Assert
  assert.deepEqual(
    [first.value, second.value],
    [1n, 2n],
    'The second store must mint from the sequence that the first made',
  );
  assert.deepEqual(await relationsIn(pool, ['public']), [
    'public.zukhruf_mutex_tokens',
    'public.zukhruf_schema_drift',
    'public.zukhruf_schema_drift_pkey',
  ]);
});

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

test('the first acquire on a database with a schema makes the sequence and the ledger in that schema, and mints from it', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();
  await pool.query('CREATE SCHEMA locks');

  // Act
  const token = await new Mutex(storeOver(pool, { schema: 'locks' })).acquire(
    'report:daily',
    async (lease) => lease.token,
  );

  // Assert
  assert.equal(token.value, 1n);
  assert.deepEqual(await relationsIn(pool, ['public', 'locks']), [
    'locks.zukhruf_mutex_tokens',
    'locks.zukhruf_schema_drift',
    'locks.zukhruf_schema_drift_pkey',
  ]);
  const { rows } = await pool.query(
    'SELECT last_value::int AS last FROM locks.zukhruf_mutex_tokens',
  );
  assert.deepEqual(rows, [{ last: 1 }]);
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

test('each key that a store holds holds its lock on a connection of its own, which no other key of the store shares', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();
  const store = storeOver(pool, { schema: 'public' });
  await using _first = await store.acquire(uniqueKey());
  await using _second = await store.acquire(uniqueKey());

  // Act
  const holders = await advisoryHolders(pool);

  // Assert
  assert.equal(holders.length, 2, 'Each held key must hold one lock');
  assert.notEqual(
    holders[0]?.pid,
    holders[1]?.pid,
    'Two held keys must hold their locks on two connections',
  );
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

test('on a pool of max 2, two held keys take both clients, so isHeld waits for a client until a key is released and then answers', async (t) => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ max: 2 });
  const store = storeOver(pool, { schema: 'public' });
  const key = uniqueKey();
  await using _held = await store.acquire(key);
  const other = await store.acquire(uniqueKey());
  const checking = store.isHeld(key);
  await waitFor(
    () =>
      assert.equal(
        pool.waitingCount,
        1,
        'isHeld must wait for a client of the pool',
      ),
    { interval: 10, signal: t.signal },
  );

  // Act
  await other[Symbol.asyncDispose]();

  // Assert
  assert.equal(await checking, true);
});

test('on a pool of max 1, a held key leaves no client, so isHeld waits with no error until the key is released and then answers false', async (t) => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ max: 1 });
  const store = storeOver(pool, { schema: 'public' });
  const key = uniqueKey();
  const held = await store.acquire(key);
  const checking = store.isHeld(key);
  await waitFor(
    () =>
      assert.equal(
        pool.waitingCount,
        1,
        'isHeld must wait for a client of the pool',
      ),
    { interval: 10, signal: t.signal },
  );

  // Act
  await held[Symbol.asyncDispose]();

  // Assert
  assert.equal(await checking, false);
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

/**
 * One test of the shared store suites over the PostgresStore case: four
 * holders and a skipped try give the host's pool five sessions, then the host
 * is disposed. Returns how many sessions the server still has on the
 * fixture's database at that moment, before the fixture drops it.
 */
async function sessionsAfterTheHostIsDisposed(
  postgresSubject: Subject,
): Promise<number> {
  await using fixture = await postgresSubject.fixture(process.env);
  // Connected before the host opens, so the count is read right after the disposal.
  const server = new URL(fixture.location);
  const database = decodeURIComponent(server.pathname.slice(1));
  server.pathname = '/postgres';
  const observer = new pg.Client({ connectionString: server.toString() });
  await observer.connect();
  try {
    {
      await using host = await postgresSubject.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holders = await Promise.all(
        [1, 2, 3, 4].map((day) => hold(mutex, `report:${day}`)),
      );
      const skipped = await mutex.acquire('report:1', async () => 'ran', {
        mode: Modes.skipIfBusy(),
      });
      await Promise.all(holders.map((holder) => holder.release()));
      assert.deepEqual(
        skipped,
        { acquired: false },
        'The try must find the key busy',
      );
    }
    // An autovacuum worker on the database is a backend too, not a session of
    // the pool.
    const { rows } = await observer.query<{ sessions: number }>(
      "SELECT count(*)::int AS sessions FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend'",
      [database],
    );
    const [row] = rows;
    if (row === undefined) throw new Error('The count gave no row');
    return row.sessions;
  } finally {
    await observer.end();
  }
}

test("a disposed PostgresStore case host leaves no session of its pool on the server, so the fixture's drop cannot end a connection the pool still owns", async () => {
  // Arrange: the case of the shared store suites. A session left behind is a
  // race, so the cycle runs 25 times, in 5 lanes at once: each cycle counts
  // the sessions of its own database, and 5 lanes keep about 35 of the shared
  // server's 100 connections in use.
  const lanes = 5;
  const cyclesOfLane = 5;

  // Act
  const sessions = (
    await Promise.all(
      Array.from({ length: lanes }, async () => {
        const counts: number[] = [];
        for (let cycle = 0; cycle < cyclesOfLane; cycle++)
          counts.push(await sessionsAfterTheHostIsDisposed(postgresSubject));
        return counts;
      }),
    )
  ).flat();

  // Assert
  assert.deepEqual(
    sessions,
    sessions.map(() => 0),
    "Each cycle's count of the sessions of the disposed host's pool that were still on the server",
  );
});
