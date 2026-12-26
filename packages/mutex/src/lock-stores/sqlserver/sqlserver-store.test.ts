import assert from 'node:assert/strict';
import { createServer } from 'node:net';

import { createClock } from '@sinonjs/fake-timers';

import { type Clock, delay, untilAborted } from '@zukhruf/async';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import {
  type SqlServerQueryable,
  quoteIdentifier,
} from '@zukhruf/sql/sqlserver';
import { waitFor } from '@zukhruf/testing/async';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { LeaseLostError, type LockHandle } from '../../index.ts';
import { uniqueKey } from '../../testing/contract/keys.ts';
import {
  type Server,
  serverAt,
  serverOf,
} from '../../testing/subjects/server.ts';
import {
  sqlServerFixture,
  sqlServerQueryable,
  sqlServerStoreOn,
} from '../../testing/subjects/sqlserver.ts';
import { SqlServerStore, leaseName } from './sqlserver-store.ts';

/**
 * The first tests are the contract of a lock store. Each test after them is a
 * design error that a probe of SQL Server found, or a rule of the lease (ADR
 * 0035). The name of the test says what the wrong design broke.
 */

const heartbeatInterval = 200;
const leaseDuration = 1_000;
/**
 * A lease that no stall of a loaded runner reaches, for a holder whose lease
 * must not end during its test (#7108).
 */
const lastingLease = 30_000;

/** A store over the fixture's database whose heartbeat and tries run on `clock`. */
const storeOver = (
  server: Server,
  clock: Clock = globalThis,
  lease = leaseDuration,
) =>
  sqlServerStoreOn(sqlServerQueryable(server), {
    heartbeatInterval,
    leaseDuration: lease,
    clock,
  });

/** Runs `text` on the queryable of the test, not in a store. */
const observe = (
  server: Server,
  text: string,
  parameters: Record<string, string> = {},
) => sqlServerQueryable(server).query(text, parameters);

/**
 * The queryable of `server` whose each statement first runs `before`, which
 * may wait or throw as a borrow of a connection to a slow or a down server
 * does, and then `answered` once the statement answers.
 */
const queryableAround = (
  server: Server,
  before: () => void | Promise<void>,
  answered: () => void,
): SqlServerQueryable => {
  const queryable = sqlServerQueryable(server);
  return {
    query: async (sql, parameters, options) => {
      await before();
      const rows = await queryable.query(sql, parameters, options);
      answered();
      return rows;
    },
    transaction: (work, options) => queryable.transaction(work, options),
  };
};

/**
 * A holder whose heartbeat runs on a clock that the test never moves, so it
 * never renews, and a store on the real clock that takes the key once the
 * lease ended, and keeps it for a lease no stall of the test reaches.
 */
async function takenOver(server: Server, signal: AbortSignal) {
  const clock = createClock();
  // Longer than the 128 characters that a message keeps of a key.
  const key = `${uniqueKey()}${'k'.repeat(128)}`;
  const held = await storeOver(server, clock).acquire(key);
  const taken = await storeOver(server, globalThis, lastingLease).acquire(key, {
    signal,
  });
  return { key, clock, held, taken };
}

test('the tokens of later grants are larger, across stores', async () => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const stores = [storeOver(server), storeOver(server)];
  const tokens: bigint[] = [];

  // Act
  for (let index = 0; index < 4; index++) {
    const store = stores[index % 2];
    assert.ok(store);
    await using handle = await store.acquire('report:daily');
    tokens.push(handle.token.value);
  }

  // Assert
  assert.deepEqual(tokens, [1n, 2n, 3n, 4n]);
});

test('a key is free for another store as soon as its release resolves', async () => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  // The holder counts its lease from its call of the grant. A lease that a slow
  // grant outlasts is lost at once, and its release then frees nothing (#8984).
  const holder = storeOver(server, globalThis, lastingLease);
  const other = storeOver(server);
  let busy = 0;

  // Act
  for (let round = 0; round < 20; round++) {
    const handle = await holder.acquire(`report:${round}`);
    await handle[Symbol.asyncDispose]();
    assert.equal(handle.signal.aborted, false, String(handle.signal.reason));
    const attempt = await other.tryAcquire(`report:${round}`);
    if (attempt) await attempt[Symbol.asyncDispose]();
    else busy++;
  }

  // Assert
  assert.equal(
    busy,
    0,
    'A release must free the key on the server before it resolves',
  );
});

test('two keys that differ only after 255 characters are two locks', async () => {
  // Arrange: a name column of 255 characters would cut a longer key.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const prefix = 'k'.repeat(255);
  await using _ = await storeOver(server).acquire(`${prefix}:a`);

  // Act
  const other = await storeOver(server).tryAcquire(`${prefix}:b`);

  // Assert
  assert.ok(other, 'A key must not wait for another key');
  await other[Symbol.asyncDispose]();
});

/** A queryable that no statement may reach: the constructor runs none. */
const unreachable: SqlServerQueryable = {
  query: () => Promise.reject(new Error('The store ran a query')),
  transaction: () => Promise.reject(new Error('The store ran a transaction')),
};

/** A store over a database that no statement reaches, with `options`. */
const storeWithout = (options: {
  heartbeatInterval: number;
  leaseDuration?: number;
}) =>
  new SqlServerStore(new SqlServerDatabase(unreachable, { schema: 'dbo' }), {
    ...options,
    clock: globalThis,
  });

test('a store refuses a lease duration that is not larger than two heartbeat intervals when it is built', () => {
  // Arrange
  const heartbeatInterval = 500;

  // Act
  const atTwo = () => storeWithout({ heartbeatInterval, leaseDuration: 1_000 });
  const aboveTwo = () =>
    storeWithout({ heartbeatInterval, leaseDuration: 1_001 });

  // Assert: a renewal must have more than one interval to answer.
  assert.throws(atTwo, RangeError);
  assert.ok(aboveTwo() instanceof SqlServerStore);
});

test('the default lease duration is 30 seconds', () => {
  // Arrange, Act
  const atTwo = () => storeWithout({ heartbeatInterval: 15_000 });
  const belowTwo = () => storeWithout({ heartbeatInterval: 14_999 });

  // Assert
  assert.throws(atTwo, RangeError);
  assert.ok(belowTwo() instanceof SqlServerStore);
});

/** The tables and the sequences of the database, as `<schema>.<name>`, in name order. */
const schemaObjects = async (server: Server) =>
  (
    await observe(
      server,
      "SELECT SCHEMA_NAME(schema_id) + N'.' + name AS name FROM sys.objects WHERE type IN ('U', 'SO') ORDER BY name",
    )
  ).map(({ name }) => String(name));

/** A store of the test over a database of `server` with `options`, which makes its objects at its first operation unless `migrate` is false. */
const storeIn = (
  server: Server,
  options: { readonly schema: string; readonly migrate?: boolean },
) =>
  new SqlServerStore(
    new SqlServerDatabase(sqlServerQueryable(server), options),
    { heartbeatInterval, leaseDuration, clock: globalThis },
  );

test('the first acquire on a database built with migrate: false where nothing was made throws SchemaDriftError that names the table and the sequence as missing, in order, and makes nothing', async () => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const store = storeIn(server, { schema: 'dbo', migrate: false });

  // Act
  const acquiring = store.acquire('report:daily');

  // Assert
  await assert.rejects(acquiring, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'dbo.zukhruf_mutex_leases', kind: 'table', drift: 'missing' },
      { name: 'dbo.zukhruf_mutex_tokens', kind: 'sequence', drift: 'missing' },
    ]);
    return true;
  });
  assert.deepEqual(await schemaObjects(server), []);
});

test('the first acquire on a fresh database makes the table, the sequence and their ledger, and a store over another database object of the same server database finds them and mints the next token', async () => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const firstToken = async (store: SqlServerStore) => {
    await using held = await store.acquire('report:daily');
    return held.token.value;
  };

  // Act
  const first = await firstToken(storeIn(server, { schema: 'dbo' }));
  const second = await firstToken(storeIn(server, { schema: 'dbo' }));

  // Assert
  assert.deepEqual(
    [first, second],
    [1n, 2n],
    'The second store must mint from the sequence that the first made',
  );
  assert.deepEqual(await schemaObjects(server), [
    'dbo.zukhruf_mutex_leases',
    'dbo.zukhruf_mutex_tokens',
    'dbo.zukhruf_schema_drift',
  ]);
});

test('the first acquire on a database built with migrate: false after the host dropped the sequence names only the sequence as missing', async () => {
  // Arrange: the store made its objects at deploy with one isHeld.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  await storeIn(server, { schema: 'dbo' }).isHeld('report:daily');
  await observe(server, 'DROP SEQUENCE dbo.zukhruf_mutex_tokens');

  // Act
  const acquiring = storeIn(server, {
    schema: 'dbo',
    migrate: false,
  }).acquire('report:daily');

  // Assert
  await assert.rejects(acquiring, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'dbo.zukhruf_mutex_tokens', kind: 'sequence', drift: 'missing' },
    ]);
    return true;
  });
});

test('the first acquire over the table and the sequence that a host made by hand keeps the value of the sequence, so the next token is larger than every token that it gave', async () => {
  // Arrange: the DDL that the store page told a host to run before #6875,
  // and tokens 1 to 41 that the sequence gave. The objects have no ledger
  // row, so they are stale.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  await observe(
    server,
    `CREATE TABLE dbo.zukhruf_mutex_leases (name binary(16) NOT NULL PRIMARY KEY, holder uniqueidentifier NULL, token bigint NOT NULL, renewed datetime2 NOT NULL, duration int NOT NULL);
     CREATE SEQUENCE dbo.zukhruf_mutex_tokens AS bigint START WITH 1 NO CACHE;`,
  );
  await observe(
    server,
    `DECLARE @first sql_variant;
     EXEC sys.sp_sequence_get_range @sequence_name = N'dbo.zukhruf_mutex_tokens', @range_size = 41, @range_first_value = @first OUTPUT;`,
  );
  await assert.rejects(
    storeIn(server, { schema: 'dbo', migrate: false }).acquire('report:daily'),
    SchemaDriftError,
  );

  // Act
  await using held = await storeIn(server, { schema: 'dbo' }).acquire(
    'report:daily',
  );

  // Assert
  assert.equal(held.token.value, 42n);
});

test('the first acquire on a database with a schema makes the table, the sequence and the ledger in that schema, and keeps its leases there', async () => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  await observe(server, 'CREATE SCHEMA locks');
  const key = uniqueKey();

  // Act
  await using held = await storeIn(server, { schema: 'locks' }).acquire(key);

  // Assert
  assert.equal(held.token.value, 1n);
  assert.deepEqual(await schemaObjects(server), [
    'locks.zukhruf_mutex_leases',
    'locks.zukhruf_mutex_tokens',
    'locks.zukhruf_schema_drift',
  ]);
  assert.deepEqual(
    await observe(
      server,
      'SELECT CAST(token AS int) AS token FROM locks.zukhruf_mutex_leases WHERE name = CONVERT(binary(16), @name, 2)',
      { name: leaseName(key) },
    ),
    [{ token: 1 }],
  );
});

test('a cancel of an acquire whose first provision gets no answer rejects at once with the reason of its signal', async (t) => {
  // Arrange: a database whose server never answers, as one behind a dead link.
  const unanswered = () => untilAborted(new Promise<never>(() => {}), t.signal);
  const store = new SqlServerStore(
    new SqlServerDatabase(
      { query: unanswered, transaction: unanswered },
      { schema: 'dbo' },
    ),
    { heartbeatInterval, leaseDuration, clock: globalThis },
  );
  const cancel = new AbortController();
  const reason = new Error('the host stops');
  const acquiring = store
    .acquire('report:daily', { signal: cancel.signal })
    .then(
      () =>
        assert.fail('An acquire on a server that never answers was granted'),
      (error: unknown) => error,
    );

  // Act
  cancel.abort(reason);

  // Assert
  assert.equal(await acquiring, reason);
});

test('a user with SELECT, INSERT and UPDATE on the table, UPDATE on the sequence and SELECT on the ledger can acquire on a database built with migrate: false', async () => {
  // Arrange: the owner provisioned the store at deploy with one isHeld; the
  // login of the app may use it, and create nothing.
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await storeIn(database, { schema: 'dbo' }).isHeld('report:daily');
  await using login = await database.login();
  const user = quoteIdentifier(login.user);
  await observe(
    database,
    `GRANT SELECT, INSERT, UPDATE ON OBJECT::dbo.zukhruf_mutex_leases TO ${user};
     GRANT UPDATE ON OBJECT::dbo.zukhruf_mutex_tokens TO ${user};
     GRANT SELECT ON OBJECT::dbo.zukhruf_schema_drift TO ${user};`,
  );

  // Act
  const store = storeIn(
    { ...serverOf(database), user: login.user, password: login.password },
    { schema: 'dbo', migrate: false },
  );
  const token = await (async () => {
    await using held = await store.acquire('report:daily');
    return held.token.value;
  })();

  // Assert
  assert.equal(token, 1n);
});

/** The lease row of `key` as the server keeps it: its holder, and its last renewal as text. */
async function leaseRow(server: Server, key: string) {
  const [row] = await observe(
    server,
    'SELECT CAST(holder AS nvarchar(36)) AS holder, CONVERT(nvarchar(27), renewed, 121) AS renewed FROM dbo.zukhruf_mutex_leases WHERE name = CONVERT(binary(16), @name, 2)',
    { name: leaseName(key) },
  );
  assert.ok(row, `The key ${key} has no lease row`);
  return { holder: row['holder'], renewed: row['renewed'] };
}

test('a store keeps the lease row of a key through the queryable of its database: the grant sets its holder, a heartbeat renews it, and the release frees it', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const clock = createClock();
  const key = uniqueKey();
  const held = await storeOver(server, clock, lastingLease).acquire(key);
  const granted = await leaseRow(server, key);
  assert.equal(typeof granted.renewed, 'string', 'The grant must set renewed');
  // A renewal writes the clock of the server, which moves in steps: 4 ms on
  // SQL Server 2025 on Linux, and up to 86 ms on a starved server. A renewal
  // in the step of the grant writes the time of the grant, and the fake clock
  // gives no second renewal, so the test waits for the next step first.
  await waitFor(
    async () => {
      const [now] = await observe(
        server,
        'SELECT CASE WHEN SYSUTCDATETIME() > CAST(@granted AS datetime2) THEN 1 ELSE 0 END AS later',
        { granted: String(granted.renewed) },
      );
      assert.equal(
        now?.['later'],
        1,
        'The clock of the server is at the grant',
      );
    },
    { interval: 1, signal: t.signal },
  );

  // Act
  await clock.tickAsync(heartbeatInterval);
  const renewed = await waitFor(
    async () => {
      const row = await leaseRow(server, key);
      assert.notEqual(
        row.renewed,
        granted.renewed,
        'No renewal reached the row',
      );
      return row;
    },
    { signal: t.signal },
  );
  await held[Symbol.asyncDispose]();
  const released = await leaseRow(server, key);

  // Assert
  assert.equal(typeof granted.holder, 'string', 'The grant must set a holder');
  assert.equal(renewed.holder, granted.holder);
  assert.equal(released.holder, null, 'The release must free the row');
  assert.equal(held.signal.aborted, false, String(held.signal.reason));
});

test('a holder that stops renewing loses its key to a waiter leaseDuration after its last renewal, on the clock of the server', async (t) => {
  // Arrange: the holder's heartbeat runs on a clock that never moves.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const key = uniqueKey();
  const held = await storeOver(server, createClock()).acquire(key);
  const [before] = await observe(
    server,
    `SELECT CONVERT(nvarchar(27), renewed, 121) AS renewed FROM dbo.zukhruf_mutex_leases WHERE name = CONVERT(binary(16), @name, 2)`,
    { name: leaseName(key) },
  );
  const renewed = before?.renewed;
  if (typeof renewed !== 'string') {
    throw new TypeError('The lease has no renewal time');
  }

  // Act
  await using _taken = await storeOver(server).acquire(key, {
    signal: t.signal,
  });

  // Assert: the server counts the wait from the last renewal of the holder.
  const [after] = await observe(
    server,
    `SELECT DATEDIFF(millisecond, CAST(@before AS datetime2), renewed) AS waited FROM dbo.zukhruf_mutex_leases WHERE name = CONVERT(binary(16), @name, 2)`,
    { name: leaseName(key), before: renewed },
  );
  assert.ok(
    Number(after?.waited) >= leaseDuration,
    `The waiter got the key ${String(after?.waited)} ms after the last renewal, before the lease of ${leaseDuration} ms ended`,
  );
  await held[Symbol.asyncDispose]();
});

test('a holder whose key another store took loses its lease at its next renewal', async (t) => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const { key, clock, held, taken } = await takenOver(
    serverAt(fixture.location),
    t.signal,
  );
  await using _taken = taken;

  // Act: the heartbeat of the holder renews.
  await clock.tickAsync(heartbeatInterval);

  // Assert
  await waitFor(() => assert.ok(held.signal.aborted), { signal: t.signal });
  const reason: unknown = held.signal.reason;
  assert.ok(reason instanceof LeaseLostError);
  assert.ok(Error.isError(reason.cause));
  assert.equal(
    reason.cause.message,
    `Another store took the key "${key.slice(0, 128)}"....`,
  );
  await held[Symbol.asyncDispose]();
});

test('the release of a holder whose key another store took leaves the key with the new holder', async (t) => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const { key, held, taken } = await takenOver(server, t.signal);
  await using _taken = taken;

  // Act
  await held[Symbol.asyncDispose]();

  // Assert
  const third = await storeOver(server, globalThis, lastingLease).tryAcquire(
    key,
  );
  await using _third = third;
  assert.equal(
    third,
    undefined,
    'A late release must not free the key of the new holder',
  );
  const reason: unknown = held.signal.reason;
  assert.ok(reason instanceof LeaseLostError);
  assert.ok(Error.isError(reason.cause));
  assert.equal(
    reason.cause.message,
    `Another store took the key "${key.slice(0, 128)}"... before the release.`,
  );
});

/** Sets read committed snapshot, the default of Azure SQL Database, on the database of `server`. */
async function readCommittedSnapshot(server: Server) {
  await observe(
    server,
    'ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT ON WITH ROLLBACK IMMEDIATE',
  );
}

const isolations = [false, true].map((snapshot) => ({
  snapshot,
  isolation: snapshot ? 'read committed snapshot' : 'locking read committed',
}));

void test.each(isolations, ({ snapshot, isolation }) =>
  test(`under ${isolation}, of stores that race for a key with no row, one holds the key at a time and the others get no error`, async () => {
    // Arrange
    await using fixture = await sqlServerFixture(process.env);
    const server = serverAt(fixture.location);
    if (snapshot) await readCommittedSnapshot(server);
    const stores = Array.from({ length: 8 }, () =>
      storeOver(server, globalThis, lastingLease),
    );
    const holders: number[] = [];

    // Act: no holder's lease ends during its round, even when a grant's
    // answer comes late on a loaded machine (#7131), so each round counts
    // every grant.
    for (let round = 0; round < 20; round++) {
      const key = uniqueKey();
      const handles: LockHandle[] = [];
      await Promise.all(
        stores.map(async (store) => {
          const handle = await store.tryAcquire(key);
          if (handle) handles.push(handle);
        }),
      );
      holders.push(handles.length);
      for (const handle of handles) await handle[Symbol.asyncDispose]();
    }

    // Assert
    assert.deepEqual(
      holders,
      holders.map(() => 1),
      'Exactly one store at a time must hold a new key',
    );
  }),
);

void test.each(isolations, ({ snapshot, isolation }) =>
  test(`under ${isolation}, of stores that race for a free key, one holds the key at a time`, async () => {
    // Arrange: each key has a row that a holder released.
    await using fixture = await sqlServerFixture(process.env);
    const server = serverAt(fixture.location);
    if (snapshot) await readCommittedSnapshot(server);
    const stores = Array.from({ length: 8 }, () =>
      storeOver(server, globalThis, lastingLease),
    );
    const holders: number[] = [];

    // Act: no holder's lease ends during its round, even when a grant's
    // answer comes late on a loaded machine (#7131), so each round counts
    // every grant.
    for (let round = 0; round < 20; round++) {
      const key = uniqueKey();
      const first = await storeOver(server, globalThis, lastingLease).acquire(
        key,
      );
      await first[Symbol.asyncDispose]();
      assert.equal(first.signal.aborted, false, String(first.signal.reason));
      const handles: LockHandle[] = [];
      await Promise.all(
        stores.map(async (store) => {
          const handle = await store.tryAcquire(key);
          if (handle) handles.push(handle);
        }),
      );
      holders.push(handles.length);
      for (const handle of handles) await handle[Symbol.asyncDispose]();
    }

    // Assert
    assert.deepEqual(
      holders,
      holders.map(() => 1),
      'Exactly one store at a time must hold a free key',
    );
  }),
);

test('a holder whose grant reaches the server three heartbeat intervals after the store called it, as over a borrow and a login of a cold pool, counts its lease from the call, so it stops before the server can end the lease', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves, so a slow
  // answer of a loaded server spends none of the lease (#6799). The store
  // made its objects with one isHeld; then the borrow of the grant takes
  // three intervals, as a cold pool's login over a slow link (#5973), and
  // each renewal fails as a login to a server that is down.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const refused = await refusedConnect(server);
  const clock = createClock();
  let link: 'up' | 'slow' | 'down' = 'up';
  const store = sqlServerStoreOn(
    queryableAround(
      server,
      () => {
        if (link === 'down') throw refused;
        if (link === 'slow') {
          clock.tick(3 * heartbeatInterval);
          link = 'down';
        }
      },
      () => {},
    ),
    { heartbeatInterval, leaseDuration, clock },
  );
  const key = uniqueKey();
  await store.isHeld(key);
  link = 'slow';
  await using held = await store.acquire(key, { signal: t.signal });

  // Act: the lease counted from the call of the grant ends in a millisecond.
  await clock.tickAsync(leaseDuration - 3 * heartbeatInterval - 1);
  const heldBeforeTheEnd = !held.signal.aborted;
  await clock.tickAsync(1);

  // Assert: the server started the lease only when the grant ran.
  assert.equal(heldBeforeTheEnd, true, String(held.signal.reason));
  assert.equal(
    held.signal.aborted,
    true,
    'The holder must stop leaseDuration after it called the grant',
  );
});

test('a holder whose renewals take longer than one heartbeat interval keeps its lease, as a renewal may take until the lease ends (#5973)', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves, so a slow
  // answer of a loaded server spends none of the lease (#6799). Each borrow
  // of a renewal waits one and a half intervals on that clock, as a renewal
  // over a slow link.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const clock = createClock();
  let slow = false;
  let answered = 0;
  const store = sqlServerStoreOn(
    queryableAround(
      server,
      async () => {
        if (slow) {
          await delay(1.5 * heartbeatInterval, { clock, signal: t.signal });
        }
      },
      () => {
        answered += 1;
      },
    ),
    { heartbeatInterval, leaseDuration, clock },
  );
  await using held = await store.acquire(uniqueKey(), { signal: t.signal });
  const grantedAnswers = answered;
  slow = true;

  // Act: two renewals, each answered one and a half intervals after it
  // started; a holder that gave a renewal one interval, or stopped two
  // intervals after its last renewal, lost its lease in the first one.
  const renewedSlowly = async (answers: number) => {
    await clock.tickAsync(heartbeatInterval);
    await clock.tickAsync(1.5 * heartbeatInterval);
    await waitFor(
      () => assert.ok(held.signal.aborted || answered === answers),
      { signal: t.signal },
    );
  };
  await renewedSlowly(grantedAnswers + 1);
  await renewedSlowly(grantedAnswers + 2);
  slow = false;

  // Assert
  assert.equal(held.signal.aborted, false, String(held.signal.reason));
  assert.equal(answered, grantedAnswers + 2, 'Both renewals must be answered');
});

/**
 * The error of a statement whose login reaches a port where nothing listens,
 * as a holder gets when it cannot reach its server. The data source logs in
 * at its first statement (ADR 0047), so the statement rejects with it.
 */
async function refusedConnect(server: Server): Promise<unknown> {
  const listener = createServer();
  await new Promise<void>((resolve) => {
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The listener has no port');
  }
  const { port } = address;
  await new Promise((resolve) => {
    listener.close(resolve);
  });
  return sqlServerQueryable({ ...server, host: '127.0.0.1', port })
    .query('SELECT 1 AS one', {})
    .then(
      () => assert.fail(`A login to the closed port ${port} succeeded`),
      (error: unknown) => error,
    );
}

test('a holder whose renewal fails with an error keeps its lease, and its next try renews the row on the server and moves the end of the lease (#7017)', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves. After the
  // grant, only the second try reaches the server: the first renewal and
  // each try after the second fail as a login to a server that is down, so
  // only the second try can move the end of the lease.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const refused = await refusedConnect(server);
  const clock = createClock();
  let tries: number | undefined;
  let answered = false;
  const store = sqlServerStoreOn(
    queryableAround(
      server,
      () => {
        if (tries === undefined) return;
        tries += 1;
        if (tries !== 2) throw refused;
      },
      () => {
        if (tries === 2) answered = true;
      },
    ),
    { heartbeatInterval, leaseDuration, clock },
  );
  const key = uniqueKey();
  await using held = await store.acquire(key);
  const [row] = await observe(
    server,
    'SELECT CONVERT(nvarchar(27), renewed, 121) AS renewed FROM dbo.zukhruf_mutex_leases WHERE name = CONVERT(binary(16), @name, 2)',
    { name: leaseName(key) },
  );
  const granted = row?.renewed;
  if (typeof granted !== 'string') {
    throw new TypeError('The lease has no renewal time');
  }
  // As in the lease-row test above: only one renewal reaches the server, and
  // in the clock step of the grant it writes the time of the grant (#8541).
  await waitFor(
    async () => {
      const [clockNow] = await observe(
        server,
        'SELECT CASE WHEN SYSUTCDATETIME() > CAST(@granted AS datetime2) THEN 1 ELSE 0 END AS later',
        { granted },
      );
      assert.equal(
        clockNow?.later,
        1,
        'The clock of the server is at the grant',
      );
    },
    { interval: 1, signal: t.signal },
  );
  tries = 0;

  // Act: the first renewal fails, and the second try reaches the server
  // before the lease of the grant ends.
  await clock.tickAsync(heartbeatInterval);
  assert.equal(tries, 1, 'The first renewal must have been called');
  await clock.tickAsync(leaseDuration - heartbeatInterval - 1);
  await waitFor(() => assert.ok(held.signal.aborted || answered), {
    signal: t.signal,
  });
  const heldAfterTheRetry = !held.signal.aborted;
  // The lease of the grant ends here.
  await clock.tickAsync(2);

  // Assert
  assert.equal(heldAfterTheRetry, true, String(held.signal.reason));
  const [now] = await observe(
    server,
    'SELECT CASE WHEN renewed > CAST(@granted AS datetime2) THEN 1 ELSE 0 END AS later FROM dbo.zukhruf_mutex_leases WHERE name = CONVERT(binary(16), @name, 2)',
    { name: leaseName(key), granted },
  );
  assert.equal(now?.later, 1, 'The second try must renew the row');
  assert.equal(
    held.signal.aborted,
    false,
    `The second try must move the end of the lease: ${String(held.signal.reason)}`,
  );
});

test('a holder whose renewals keep failing with an error keeps its lease until leaseDuration after its last renewal that succeeded, and then loses it with a cause that names the deadline over the last error (#7017)', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves. The grant
  // and the first renewal reach the server; each statement after them fails
  // as a login to a server that is down.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const refused = await refusedConnect(server);
  const clock = createClock();
  let reachable = true;
  let answered = 0;
  let refusals = 0;
  const store = sqlServerStoreOn(
    queryableAround(
      server,
      () => {
        if (reachable) return;
        refusals += 1;
        throw refused;
      },
      () => {
        answered += 1;
      },
    ),
    { heartbeatInterval, leaseDuration, clock },
  );
  // Longer than the 128 characters that a message keeps of a key.
  const key = `${uniqueKey()}${'k'.repeat(128)}`;
  await using held = await store.acquire(key);
  const grantedAnswers = answered;
  await clock.tickAsync(heartbeatInterval);
  await waitFor(() => assert.equal(answered, grantedAnswers + 1), {
    signal: t.signal,
  });
  reachable = false;

  // Act
  await clock.tickAsync(leaseDuration - 1);
  const heldBeforeTheDeadline = !held.signal.aborted;
  const triesBeforeTheDeadline = refusals;
  await clock.tickAsync(1);

  // Assert
  assert.equal(heldBeforeTheDeadline, true, String(held.signal.reason));
  assert.ok(
    triesBeforeTheDeadline >= 2,
    `The holder must try a failed renewal again; it tried ${triesBeforeTheDeadline} times`,
  );
  assert.equal(
    held.signal.aborted,
    true,
    'The holder must stop at its deadline',
  );
  const reason: unknown = held.signal.reason;
  assert.ok(reason instanceof LeaseLostError);
  assert.ok(Error.isError(reason.cause));
  assert.equal(
    reason.cause.message,
    `No renewal of "${key.slice(0, 128)}"... succeeded within the lease of ${leaseDuration} ms.`,
  );
  assert.equal(reason.cause.cause, refused);
  const triesAtTheLoss = refusals;
  await clock.tickAsync(2 * heartbeatInterval);
  assert.equal(
    refusals,
    triesAtTheLoss,
    'A holder that lost its lease must not try to renew it',
  );
});

test('a holder whose heartbeat interval is longer than a second tries a failed renewal again after one second, as Consul does (#7017)', async () => {
  // Arrange: the heartbeat runs on a clock that the test moves; each
  // statement after the grant fails as a login to a server that is down.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const refused = await refusedConnect(server);
  const clock = createClock();
  let tries: number | undefined;
  const store = sqlServerStoreOn(
    queryableAround(
      server,
      () => {
        if (tries === undefined) return;
        tries += 1;
        throw refused;
      },
      () => {},
    ),
    { heartbeatInterval: 3_000, leaseDuration: 10_000, clock },
  );
  await using held = await store.acquire(uniqueKey());
  tries = 0;
  await clock.tickAsync(3_000);
  assert.equal(tries, 1, 'The first renewal must have been called');

  // Act
  await clock.tickAsync(999);
  const beforeASecond = tries;
  await clock.tickAsync(1);

  // Assert
  assert.equal(beforeASecond, 1);
  assert.equal(tries, 2, 'The second try must come one second after the first');
  assert.equal(held.signal.aborted, false, String(held.signal.reason));
});

test('a holder whose heartbeat wakes after its lease ended sends no renewal, and loses its lease', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves past the
  // whole lease at once, as an event loop that woke late.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const clock = createClock();
  let calls = 0;
  const store = sqlServerStoreOn(
    queryableAround(
      server,
      () => {
        calls += 1;
      },
      () => {},
    ),
    { heartbeatInterval, leaseDuration, clock },
  );
  await using held = await store.acquire(uniqueKey());
  const beforeTheWake = calls;

  // Act
  clock.jump(leaseDuration + heartbeatInterval);

  // Assert: the heartbeat either sends a renewal or gives up.
  await waitFor(
    () => assert.ok(held.signal.aborted || calls !== beforeTheWake),
    { signal: t.signal },
  );
  assert.ok(held.signal.reason instanceof LeaseLostError);
  assert.equal(
    calls,
    beforeTheWake,
    'A renewal after the lease ended must not go to the server, where it would renew a lease that its holder gave up',
  );
});
