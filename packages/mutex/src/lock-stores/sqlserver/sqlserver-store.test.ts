import assert from 'node:assert/strict';
import { createServer } from 'node:net';

import { createClock } from '@sinonjs/fake-timers';

import { type Clock, delay } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { quoteIdentifier } from '@zukhruf/sql/sqlserver';
import { waitFor } from '@zukhruf/testing/async';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { LeaseLostError, type LockHandle } from '../../index.ts';
import { uniqueKey } from '../../testing/contract/keys.ts';
import {
  type Server,
  serverAt,
  serverFixture,
  serverOf,
} from '../../testing/subjects/server.ts';
import {
  installOn,
  sqlServerFixture,
  sqlServerSession,
  sqlServerStoreOn,
} from '../../testing/subjects/sqlserver.ts';
import {
  type SqlServerSession,
  SqlServerStore,
  leaseName,
} from './sqlserver-store.ts';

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
  sqlServerStoreOn(() => sqlServerSession(server), {
    heartbeatInterval,
    leaseDuration: lease,
    clock,
  });

/** Runs `text` on a session of the test, not of a store. */
async function observe(
  server: Server,
  text: string,
  parameters: Record<string, string> = {},
) {
  const session = await sqlServerSession(server);
  try {
    return await session.query(text, parameters);
  } finally {
    session.close();
  }
}

/**
 * A holder whose heartbeat runs on a clock that the test never moves, so it
 * never renews, and a store on the real clock that takes the key once the
 * lease ended, and keeps it for a lease no stall of the test reaches.
 */
async function takenOver(server: Server, signal: AbortSignal) {
  const clock = createClock();
  const key = uniqueKey();
  const held = await (await storeOver(server, clock)).acquire(key);
  const taken = await (
    await storeOver(server, globalThis, lastingLease)
  ).acquire(key, { signal });
  return { key, clock, held, taken };
}

test('the tokens of later grants are larger, across stores', async () => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const stores = await Promise.all([storeOver(server), storeOver(server)]);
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
  const holder = await storeOver(server);
  const other = await storeOver(server);
  let busy = 0;

  // Act
  for (let round = 0; round < 20; round++) {
    const handle = await holder.acquire(`report:${round}`);
    await handle[Symbol.asyncDispose]();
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
  await using _ = await (await storeOver(server)).acquire(`${prefix}:a`);

  // Act
  const other = await (await storeOver(server)).tryAcquire(`${prefix}:b`);

  // Assert
  assert.ok(other, 'A key must not wait for another key');
  await other[Symbol.asyncDispose]();
});

/** The error of a connect that the test refuses: open got past its own checks. */
const connected = new Error('open connected');

const unconnected = {
  connect: () => Promise.reject(connected),
  clock: globalThis,
};

test('open refuses a lease duration that is not larger than two heartbeat intervals, before it connects', async () => {
  // Arrange
  const options = { ...unconnected, heartbeatInterval: 500 };

  // Act
  const atTwo = SqlServerStore.open({ ...options, leaseDuration: 1_000 });
  const aboveTwo = SqlServerStore.open({ ...options, leaseDuration: 1_001 });

  // Assert: a renewal must have more than one interval to answer.
  await assert.rejects(atTwo, RangeError);
  await assert.rejects(aboveTwo, connected);
});

test('the default lease duration is 30 seconds', async () => {
  // Arrange, Act
  const atTwo = SqlServerStore.open({
    ...unconnected,
    heartbeatInterval: 15_000,
  });
  const belowTwo = SqlServerStore.open({
    ...unconnected,
    heartbeatInterval: 14_999,
  });

  // Assert
  await assert.rejects(atTwo, RangeError);
  await assert.rejects(belowTwo, connected);
});

/** A new database where the host installed nothing. */
const emptyFixture = async () =>
  serverFixture(
    await new SqlServer({ environment: process.env }).database(),
    async () => {},
  );

/** The tables and the sequences of the database, as `<schema>.<name>`, in name order. */
const objectsOf = async (server: Server) =>
  (
    await observe(
      server,
      "SELECT SCHEMA_NAME(schema_id) + N'.' + name AS name FROM sys.objects WHERE type IN ('U', 'SO') ORDER BY name",
    )
  ).map(({ name }) => String(name));

/** Opens a store of the test in `schema`. */
const openIn = (server: Server, schema?: string) =>
  SqlServerStore.open({
    connect: () => sqlServerSession(server),
    ...(schema === undefined ? {} : { schema }),
    heartbeatInterval,
    leaseDuration,
    clock: globalThis,
  });

test('open on a database where the host installed nothing throws SchemaDriftError that names the table and the sequence as missing, in order, and makes nothing', async () => {
  // Arrange
  await using fixture = await emptyFixture();
  const server = serverAt(fixture.location);

  // Act
  const opening = openIn(server);

  // Assert
  await assert.rejects(opening, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'dbo.zukhruf_mutex_leases', kind: 'table', drift: 'missing' },
      { name: 'dbo.zukhruf_mutex_tokens', kind: 'sequence', drift: 'missing' },
    ]);
    return true;
  });
  assert.deepEqual(await objectsOf(server), []);
});

test('open after the host dropped the sequence names only the sequence as missing', async () => {
  // Arrange
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  await observe(server, 'DROP SEQUENCE dbo.zukhruf_mutex_tokens');

  // Act
  const opening = openIn(server);

  // Assert
  await assert.rejects(opening, (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'dbo.zukhruf_mutex_tokens', kind: 'sequence', drift: 'missing' },
    ]);
    return true;
  });
});

test('install over the table and the sequence that a host made by hand keeps the value of the sequence, so the next token is larger than every token that it gave', async () => {
  // Arrange: the DDL that the store page told a host to run before #6875,
  // and tokens 1 to 41 that the sequence gave. The objects have no ledger
  // row, so they are stale.
  await using fixture = await emptyFixture();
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
  await assert.rejects(openIn(server), SchemaDriftError);

  // Act
  await installOn(server);
  await using held = await (await openIn(server)).acquire('report:daily');

  // Assert
  assert.equal(held.token.value, 42n);
});

test('install with a schema makes the table, the sequence and the ledger in that schema, and open with that schema keeps its leases there', async () => {
  // Arrange
  await using fixture = await emptyFixture();
  const server = serverAt(fixture.location);
  await observe(server, 'CREATE SCHEMA locks');

  // Act
  await installOn(server, { schema: 'locks' });
  const key = uniqueKey();
  await using held = await (await openIn(server, 'locks')).acquire(key);

  // Assert
  assert.equal(held.token.value, 1n);
  assert.deepEqual(await objectsOf(server), [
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

test('open gives its signal to the check, and closes the session whose query the signal stopped', async () => {
  // Arrange: a session whose query answers only after the host stopped, as
  // a slow server; the host stops while the first query runs.
  const reason = new Error('the host stops');
  const late = new Error('the query answered after the host stopped');
  const cancel = new AbortController();
  let closes = 0;
  const session: SqlServerSession = {
    query: () => {
      cancel.abort(reason);
      return new Promise((_, reject) => setTimeout(() => reject(late), 500));
    },
    on: () => undefined,
    close: () => {
      closes += 1;
    },
  };

  // Act
  const opening = SqlServerStore.open({
    connect: async () => session,
    heartbeatInterval,
    leaseDuration,
    clock: globalThis,
    signal: cancel.signal,
  });

  // Assert
  await assert.rejects(opening, (error) => error === reason);
  assert.equal(closes, 1);
});

test('a user with SELECT, INSERT and UPDATE on the table, UPDATE on the sequence and SELECT on the ledger can open and acquire', async () => {
  // Arrange: the owner installed the store; the login of the app may use it, and create nothing.
  await using database = await new SqlServer({
    environment: process.env,
  }).database();
  await installOn(database);
  await using login = await database.login();
  const user = quoteIdentifier(login.user);
  await observe(
    database,
    `GRANT SELECT, INSERT, UPDATE ON OBJECT::dbo.zukhruf_mutex_leases TO ${user};
     GRANT UPDATE ON OBJECT::dbo.zukhruf_mutex_tokens TO ${user};
     GRANT SELECT ON OBJECT::dbo.zukhruf_schema_drift TO ${user};`,
  );

  // Act
  const store = await openIn({
    ...serverOf(database),
    user: login.user,
    password: login.password,
  });
  const token = await (async () => {
    await using held = await store.acquire('report:daily');
    return held.token.value;
  })();

  // Assert
  assert.equal(token, 1n);
});

test('a holder that stops renewing loses its key to a waiter leaseDuration after its last renewal, on the clock of the server', async (t) => {
  // Arrange: the holder's heartbeat runs on a clock that never moves.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const key = uniqueKey();
  const held = await (await storeOver(server, createClock())).acquire(key);
  const [before] = await observe(
    server,
    `SELECT CONVERT(nvarchar(27), renewed, 121) AS renewed FROM dbo.zukhruf_mutex_leases WHERE name = CONVERT(binary(16), @name, 2)`,
    { name: leaseName(key) },
  );
  assert.ok(typeof before?.renewed === 'string');

  // Act
  await using _taken = await (
    await storeOver(server)
  ).acquire(key, {
    signal: t.signal,
  });

  // Assert: the server counts the wait from the last renewal of the holder.
  const [after] = await observe(
    server,
    `SELECT DATEDIFF(millisecond, CAST(@before AS datetime2), renewed) AS waited FROM dbo.zukhruf_mutex_leases WHERE name = CONVERT(binary(16), @name, 2)`,
    { name: leaseName(key), before: before.renewed },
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
  const { clock, held, taken } = await takenOver(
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
  assert.match(String(reason.cause), /Another store took the key/);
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
  const third = await (
    await storeOver(server, globalThis, lastingLease)
  ).tryAcquire(key);
  await using _third = third;
  assert.equal(
    third,
    undefined,
    'A late release must not free the key of the new holder',
  );
  const reason: unknown = held.signal.reason;
  assert.ok(reason instanceof LeaseLostError);
  assert.match(String(reason.cause), /before the release/);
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
    const stores = await Promise.all(
      Array.from({ length: 8 }, () =>
        storeOver(server, globalThis, lastingLease),
      ),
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
    const stores = await Promise.all(
      Array.from({ length: 8 }, () =>
        storeOver(server, globalThis, lastingLease),
      ),
    );
    const holders: number[] = [];

    // Act: no holder's lease ends during its round, even when a grant's
    // answer comes late on a loaded machine (#7131), so each round counts
    // every grant.
    for (let round = 0; round < 20; round++) {
      const key = uniqueKey();
      const first = await (
        await storeOver(server, globalThis, lastingLease)
      ).acquire(key);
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

test('a holder whose first session comes later than two heartbeat intervals keeps its lease, as the server starts the lease when the grant runs', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves, so a slow
  // answer of a loaded server spends none of the lease (#6799). The session
  // of the grant comes three intervals late, as a cold pool's over a slow link
  // (#5973), and each renewal fails as a connect to a server that is down, so
  // only the start of the count keeps the lease.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const refused = await refusedConnect(server);
  const clock = createClock();
  let connects = 0;
  const store = await sqlServerStoreOn(
    async () => {
      connects += 1;
      if (connects > 2) throw refused;
      if (connects === 2) clock.tick(3 * heartbeatInterval);
      return sqlServerSession(server);
    },
    { heartbeatInterval, leaseDuration, clock },
  );
  await using held = await store.acquire(uniqueKey(), { signal: t.signal });

  // Act: a lease counted from before the session would have ended three
  // intervals ago; the one counted from the grant ends in a millisecond.
  await clock.tickAsync(leaseDuration - 1);

  // Assert
  assert.equal(held.signal.aborted, false, String(held.signal.reason));
});

test('a holder whose renewals take longer than one heartbeat interval keeps its lease, as a renewal may take until the lease ends (#5973)', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves, so a slow
  // answer of a loaded server spends none of the lease (#6799). Each connect
  // of a renewal waits one and a half intervals on that clock, as a renewal
  // over a slow link.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const clock = createClock();
  let slow = false;
  let answered = 0;
  const store = await sqlServerStoreOn(
    async () => {
      if (slow) {
        await delay(1.5 * heartbeatInterval, { clock, signal: t.signal });
      }
      const session = await sqlServerSession(server);
      return {
        query: async (text, parameters) => {
          const rows = await session.query(text, parameters);
          answered += 1;
          return rows;
        },
        on: (event, listener) => session.on(event, listener),
        close: () => session.close(),
      };
    },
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
 * The error of a session whose login reaches a port where nothing listens, as
 * a holder gets when it cannot reach its server. The session logs in at its
 * first query (ADR 0047), so the query rejects with it.
 */
async function refusedConnect(server: Server): Promise<unknown> {
  const listener = createServer();
  await new Promise<void>((resolve) =>
    listener.listen(0, '127.0.0.1', resolve),
  );
  const address = listener.address();
  assert.ok(typeof address === 'object' && address !== null);
  const { port } = address;
  await new Promise((resolve) => listener.close(resolve));
  const session = await sqlServerSession({
    ...server,
    host: '127.0.0.1',
    port,
  });
  try {
    return await session.query('SELECT 1 AS one', {}).then(
      () => assert.fail(`A login to the closed port ${port} succeeded`),
      (error: unknown) => error,
    );
  } finally {
    session.close();
  }
}

test(
  'a holder whose renewal fails with an error keeps its lease, and its next try renews the row on the server and moves the end of the lease (#7017)',
  { todo: '#8541' },
  async (t) => {
    // Arrange: the heartbeat runs on a clock that the test moves. After the
    // grant, only the second try reaches the server: the first renewal and
    // each try after the second fail as a connect to a server that is down, so
    // only the second try can move the end of the lease.
    await using fixture = await sqlServerFixture(process.env);
    const server = serverAt(fixture.location);
    const refused = await refusedConnect(server);
    const clock = createClock();
    let tries: number | undefined;
    let answered = false;
    const store = await sqlServerStoreOn(
      async () => {
        if (tries === undefined) return sqlServerSession(server);
        tries += 1;
        if (tries !== 2) throw refused;
        const session = await sqlServerSession(server);
        return {
          query: async (text, parameters) => {
            const rows = await session.query(text, parameters);
            answered = true;
            return rows;
          },
          on: (event, listener) => session.on(event, listener),
          close: () => session.close(),
        };
      },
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
    assert.ok(typeof granted === 'string');
    tries = 0;

    // Act: the first renewal fails, and the second try reaches the server
    // before the lease of the grant ends.
    await clock.tickAsync(heartbeatInterval);
    assert.equal(tries, 1, 'The first renewal must have connected');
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
  },
);

test('a holder whose renewals keep failing with an error keeps its lease until leaseDuration after its last renewal that succeeded, and then loses it with a cause that names the deadline over the last error (#7017)', async (t) => {
  // Arrange: the heartbeat runs on a clock that the test moves. The grant
  // and the first renewal reach the server; each connect after them fails
  // as a connect to a server that is down.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const refused = await refusedConnect(server);
  const clock = createClock();
  let reachable = true;
  let answered = 0;
  let refusals = 0;
  const store = await sqlServerStoreOn(
    async () => {
      if (!reachable) {
        refusals += 1;
        throw refused;
      }
      const session = await sqlServerSession(server);
      return {
        query: async (text, parameters) => {
          const rows = await session.query(text, parameters);
          answered += 1;
          return rows;
        },
        on: (event, listener) => session.on(event, listener),
        close: () => session.close(),
      };
    },
    { heartbeatInterval, leaseDuration, clock },
  );
  await using held = await store.acquire(uniqueKey());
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
  assert.match(
    reason.cause.message,
    new RegExp(`succeeded within the lease of ${leaseDuration} ms`),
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
  // connect after the grant fails as a connect to a server that is down.
  await using fixture = await sqlServerFixture(process.env);
  const server = serverAt(fixture.location);
  const refused = await refusedConnect(server);
  const clock = createClock();
  let tries: number | undefined;
  const store = await sqlServerStoreOn(
    async () => {
      if (tries === undefined) return sqlServerSession(server);
      tries += 1;
      throw refused;
    },
    { heartbeatInterval: 3_000, leaseDuration: 10_000, clock },
  );
  await using held = await store.acquire(uniqueKey());
  tries = 0;
  await clock.tickAsync(3_000);
  assert.equal(tries, 1, 'The first renewal must have connected');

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
  let connects = 0;
  const store = await sqlServerStoreOn(
    () => {
      connects += 1;
      return sqlServerSession(server);
    },
    { heartbeatInterval, leaseDuration, clock },
  );
  await using held = await store.acquire(uniqueKey());
  const beforeTheWake = connects;

  // Act
  clock.jump(leaseDuration + heartbeatInterval);

  // Assert: the heartbeat either sends a renewal or gives up.
  await waitFor(
    () => assert.ok(held.signal.aborted || connects !== beforeTheWake),
    { signal: t.signal },
  );
  assert.ok(held.signal.reason instanceof LeaseLostError);
  assert.equal(
    connects,
    beforeTheWake,
    'A renewal after the lease ended must not go to the server, where it would renew a lease that its holder gave up',
  );
});
