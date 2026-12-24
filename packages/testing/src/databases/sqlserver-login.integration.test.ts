import assert from 'node:assert/strict';

import sql from 'mssql';

import { test } from '@zukhruf/parameterized-test';

import { SqlServer, type SqlServerDatabase } from './sqlserver.ts';

const sqlServer = new SqlServer({ environment: process.env });

/**
 * A connected pool of `config`, which `await using` closes. A pool whose
 * session the server killed emits `error`, which would end the process with
 * no listener.
 */
async function openPool(
  config: sql.config,
): Promise<sql.ConnectionPool & AsyncDisposable> {
  const pool = new sql.ConnectionPool(config);
  pool.on('error', () => {});
  await pool.connect();
  return Object.assign(pool, {
    [Symbol.asyncDispose]: () => pool.close(),
  });
}

/**
 * A session of `config` that lives until the server ends it: its pool keeps
 * an idle connection for 10 minutes, where mssql's default closes it after
 * 30 s, so no wait of the test ends it.
 */
async function openLiveSession(
  config: sql.config,
): Promise<sql.ConnectionPool & AsyncDisposable> {
  const session = await openPool({
    ...config,
    pool: { idleTimeoutMillis: 600_000 },
  });
  await session.request().query('SELECT 1');
  return session;
}

/** What the server of `observer` holds of `user`: its logins, the users of that name in the database of `observer`, and the sessions of the login. */
async function principals(observer: SqlServerDatabase, user: string) {
  await using owner = await openPool(observer.config);
  const { recordset } = await owner
    .request()
    .input('user', user)
    .query<{
      logins: number;
      users: number;
      sessions: number;
    }>(
      `SELECT
      (SELECT COUNT(*) FROM sys.server_principals WHERE name = @user) AS logins,
      (SELECT COUNT(*) FROM sys.database_principals WHERE name = @user) AS users,
      (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE login_name = @user) AS sessions`,
    );
  return recordset[0];
}

test('a login connects to the database with its config and can do only what the test granted: a SELECT on a table that the test did not grant fails with 229', async () => {
  // Arrange
  await using database = await sqlServer.database();
  await using owner = await openPool(database.config);
  await owner.request().batch(`CREATE TABLE dbo.granted (id int);
INSERT INTO dbo.granted VALUES (1);
CREATE TABLE dbo.hidden (id int);
INSERT INTO dbo.hidden VALUES (2);`);
  await using login = await database.login();
  await owner
    .request()
    .batch(`GRANT SELECT ON OBJECT::dbo.granted TO [${login.user}];`);

  // Act
  await using session = await openPool(login.config);
  const granted = await session
    .request()
    .query<{ id: number; login: string }>(
      'SELECT id, SUSER_NAME() AS login FROM dbo.granted',
    );
  const hidden = session.request().query('SELECT id FROM dbo.hidden');

  // Assert
  assert.deepEqual(granted.recordset, [{ id: 1, login: login.user }]);
  await assert.rejects(hidden, (error) => {
    assert.ok(error instanceof sql.RequestError);
    assert.equal(error.number, 229);
    return true;
  });
});

test('the disposal of a login ends its live session, then leaves no login on the server and no user in the database', async () => {
  // Arrange
  await using database = await sqlServer.database();
  await using login = await database.login();
  await using _session = await openLiveSession(login.config);

  // Act
  await login[Symbol.asyncDispose]();

  // Assert
  assert.deepEqual(
    { ...(await principals(database, login.user)) },
    { logins: 0, users: 0, sessions: 0 },
  );
});

void test.each(
  [
    {
      owns: 'a schema',
      make: (user: string) => `CREATE SCHEMA own AUTHORIZATION [${user}];`,
    },
    {
      owns: 'a role',
      make: (user: string) => `CREATE ROLE own AUTHORIZATION [${user}];`,
    },
    {
      owns: 'a table',
      make: (user: string) =>
        `CREATE TABLE dbo.own (id int); ALTER AUTHORIZATION ON dbo.own TO [${user}];`,
    },
    {
      owns: 'a grant that it gave',
      make: (user: string) =>
        `CREATE ROLE reader; CREATE TABLE dbo.own (id int);
GRANT SELECT ON dbo.own TO [${user}] WITH GRANT OPTION;
EXECUTE AS USER = '${user}'; GRANT SELECT ON dbo.own TO reader; REVERT;`,
    },
    {
      owns: 'the execution context of a procedure',
      make: (user: string) =>
        `EXEC ('CREATE PROCEDURE dbo.own WITH EXECUTE AS ''${user}'' AS SELECT 1');`,
    },
  ],
  ({ owns, make }) =>
    test(`the disposal of a login whose user has ${owns} drops the login and leaves the user to the drop of the database`, async () => {
      // Arrange
      await using database = await sqlServer.database();
      await using login = await database.login();
      await using owner = await openPool(database.config);
      await owner.request().batch(make(login.user));

      // Act
      await login[Symbol.asyncDispose]();

      // Assert
      assert.deepEqual(
        { ...(await principals(database, login.user)) },
        { logins: 0, users: 1, sessions: 0 },
      );
    }),
);

test('two logins of one database are different logins, and each connects as itself', async () => {
  // Arrange
  await using database = await sqlServer.database();

  // Act
  await using first = await database.login();
  await using second = await database.login();

  // Assert
  const logins = [];
  for (const login of [first, second]) {
    await using session = await openPool(login.config);
    const { recordset } = await session
      .request()
      .query<{ login: string }>('SELECT SUSER_NAME() AS login');
    logins.push(recordset[0]?.login);
  }
  assert.notEqual(first.user, second.user);
  assert.notEqual(first.password, second.password);
  assert.deepEqual(logins, [first.user, second.user]);
});

test("the drop of a database ends the session of its login that is still alive, and the login's disposal after the drop leaves no login on the server", async () => {
  // Arrange: the database goes first, while the login and its session live.
  await using observer = await sqlServer.database();
  await using dropping = new AsyncDisposableStack();
  const database = dropping.use(await sqlServer.database());
  await using login = await database.login();
  await using _session = await openLiveSession(login.config);

  // Act
  await dropping.move().disposeAsync();
  await login[Symbol.asyncDispose]();

  // Assert
  await using owner = await openPool(observer.config);
  const { recordset } = await owner
    .request()
    .input('name', database.database)
    .query<{ id: number | null }>('SELECT DB_ID(@name) AS id');
  assert.deepEqual(
    {
      database: recordset[0]?.id,
      ...(await principals(observer, login.user)),
    },
    { database: null, logins: 0, users: 0, sessions: 0 },
  );
});
