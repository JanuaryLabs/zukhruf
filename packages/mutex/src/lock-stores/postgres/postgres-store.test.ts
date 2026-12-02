import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import pg from 'pg';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import { Postgres, postgresPool } from '@zukhruf/testing/postgres';

import { Modes, Mutex } from '../../index.ts';
import type { Subject } from '../../testing/contract/subject.ts';
import { hold } from '../../testing/hold.ts';
import {
  installAt,
  subject as postgresSubject,
} from '../../testing/subjects/postgres.ts';
import { type PostgresSession, PostgresStore } from './index.ts';

/**
 * Each test is a design error that the review of PostgresStore found. The
 * name of the test says what the wrong design broke.
 */

const heartbeatInterval = 200;

/** A new database where the host installed the store. */
async function postgresDatabase() {
  const database = await new Postgres({ environment: process.env }).database();
  await installAt(database.connectionString);
  return database;
}

const storeOver = (pool: Pick<pg.Pool, 'connect'>, schema?: string) =>
  PostgresStore.open({
    connect: () => pool.connect(),
    ...(schema === undefined ? {} : { schema }),
    heartbeatInterval,
    clock: globalThis,
  });

/** The relations of the schemas, as `<schema>.<name>`, in name order. */
async function relationsOf(pool: pg.Pool, schemas: readonly string[]) {
  const { rows } = await pool.query<{ name: string }>(
    `SELECT n.nspname || '.' || c.relname AS name
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($1) ORDER BY name`,
    [schemas],
  );
  return rows.map(({ name }) => name);
}

test('open on a database where the host installed nothing throws SchemaDriftError that names the sequence as missing, and makes nothing', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();

  // Act
  const opening = storeOver(pool);

  // Assert
  await assert.rejects(opening, (error) => {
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
  assert.deepEqual(await relationsOf(pool, ['public']), []);
});

test('install over the sequence that a host made by hand keeps its value, so the next token is larger than every token that it gave', async () => {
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
  await assert.rejects(storeOver(pool), (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'public.zukhruf_mutex_tokens', kind: 'sequence', drift: 'stale' },
    ]);
    return true;
  });

  // Act
  await installAt(database.connectionString);
  const token = await new Mutex(await storeOver(pool)).acquire(
    'report:daily',
    async (lease) => lease.token,
  );

  // Assert
  assert.equal(token.value, 42n);
});

test('install with a schema makes the sequence and the ledger in that schema, and open with that schema mints from it', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();
  await pool.query('CREATE SCHEMA locks');

  // Act
  await installAt(database.connectionString, { schema: 'locks' });
  const token = await new Mutex(await storeOver(pool, 'locks')).acquire(
    'report:daily',
    async (lease) => lease.token,
  );

  // Assert
  assert.equal(token.value, 1n);
  assert.deepEqual(await relationsOf(pool, ['public', 'locks']), [
    'locks.zukhruf_mutex_tokens',
    'locks.zukhruf_schema_drift',
    'locks.zukhruf_schema_drift_pkey',
  ]);
  const { rows } = await pool.query(
    'SELECT last_value::int AS last FROM locks.zukhruf_mutex_tokens',
  );
  assert.deepEqual(rows, [{ last: 1 }]);
});

test('open gives its signal to the check, and destroys the session whose query the signal stopped', async () => {
  // Arrange: a session whose query answers only after the host stopped, as
  // a slow server; the host stops while the first query runs.
  const reason = new Error('the host stops');
  const late = new Error('the query answered after the host stopped');
  const cancel = new AbortController();
  const released: boolean[] = [];
  const session: PostgresSession = {
    query: () => {
      cancel.abort(reason);
      return new Promise((_, reject) => setTimeout(() => reject(late), 500));
    },
    on: () => session,
    off: () => session,
    release: (destroy) => void released.push(destroy),
  };

  // Act
  const opening = PostgresStore.open({
    connect: async () => session,
    heartbeatInterval,
    clock: globalThis,
    signal: cancel.signal,
  });

  // Assert
  await assert.rejects(opening, (error) => error === reason);
  assert.deepEqual(released, [true]);
});

test('a role with USAGE on the schema and the sequence, and SELECT on the ledger, can open and acquire', async () => {
  // Arrange: the owner installed the store; the role of the app may use it, and create nothing.
  await using database = await postgresDatabase();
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
    const token = await new Mutex(await storeOver(app.pool)).acquire(
      'report:daily',
      async (lease) => lease.token,
    );

    // Assert
    assert.equal(token.value, 1n);
  } finally {
    // A role belongs to the server, not to the database of the test.
    await owner.query(`DROP OWNED BY ${role}`);
    await owner.query(`DROP ROLE ${role}`);
    await owner.end();
  }
});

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
    const { rows } = await observer.query(
      "SELECT count(*)::int AS sessions FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend'",
      [database],
    );
    return rows[0].sessions;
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
