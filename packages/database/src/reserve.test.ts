import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { MssqlDataSource } from '@zukhruf/sql/mssql';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { Postgres } from '@zukhruf/testing/postgres';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { PostgresDatabase } from './postgres.ts';
import type { SqliteDatabase } from './sqlite.ts';
import { SqlServerDatabase } from './sqlserver.ts';

test('postgres: reserve on a database over a data source lends one connection, whose session keeps its TEMP table between calls and from the database', async () => {
  await using server = await new Postgres({
    environment: process.env,
  }).database();
  const database = new PostgresDatabase(
    new NodePostgresQueryable(server.pool(), globalThis),
    { schema: 'app' },
  );

  await using connection = await database.reserve();
  await connection.query('CREATE TEMP TABLE reserved_notes (id int)', []);
  await connection.query('INSERT INTO reserved_notes (id) VALUES (1)', []);
  const kept = await connection.query('SELECT id FROM reserved_notes', []);
  const [elsewhere] = await database.queryable.query(
    "SELECT to_regclass('pg_temp.reserved_notes') IS NOT NULL AS found",
    [],
  );

  assert.deepEqual(
    { kept: kept.map((row) => Number(row['id'])), elsewhere: elsewhere },
    { kept: [1], elsewhere: { found: false } },
  );
});

test('postgres: reserve with an aborted signal rejects with the reason of the signal', async () => {
  await using server = await new Postgres({
    environment: process.env,
  }).database();
  const database = new PostgresDatabase(
    new NodePostgresQueryable(server.pool(), globalThis),
    { schema: 'app' },
  );
  const reason = new Error('stop');

  await assert.rejects(
    async () => {
      // A connection lent in spite of the signal goes back to the pool.
      await using _lent = await database.reserve({
        signal: AbortSignal.abort(reason),
      });
    },
    (error) => error === reason,
  );
});

test('sqlserver: reserve on a database over a data source lends one connection, whose session keeps its #temp table between calls and from the database', async () => {
  await using server = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = new MssqlDataSource(server.config);
  const database = new SqlServerDatabase(source, { schema: 'app' });

  await using connection = await database.reserve();
  await connection.batch(
    'CREATE TABLE #reserved_notes (id int); INSERT INTO #reserved_notes (id) VALUES (1)',
  );
  const kept = await connection.query('SELECT id FROM #reserved_notes', {});
  const [elsewhere] = await database.queryable.query(
    "SELECT CASE WHEN OBJECT_ID(N'tempdb..#reserved_notes') IS NULL THEN 0 ELSE 1 END AS found",
    {},
  );

  assert.deepEqual(
    { kept: kept.map((row) => Number(row['id'])), elsewhere: elsewhere },
    { kept: [1], elsewhere: { found: 0 } },
  );
});

test('sqlserver: reserve with an aborted signal rejects with the reason of the signal', async () => {
  await using server = await new SqlServer({
    environment: process.env,
  }).database();
  await using source = new MssqlDataSource(server.config);
  const database = new SqlServerDatabase(source, { schema: 'app' });
  const reason = new Error('stop');

  await assert.rejects(
    async () => {
      // A connection lent in spite of the signal goes back to the pool.
      await using _lent = await database.reserve({
        signal: AbortSignal.abort(reason),
      });
    },
    (error) => error === reason,
  );
});

// `nx run database:typecheck` proves each line under `@ts-expect-error`: it
// fails when such a line compiles. The function never runs.
function reserveNeedsADataSource(
  overAPool: PostgresDatabase<NodePostgresQueryable>,
  overAQueryable: PostgresDatabase,
  overASource: SqlServerDatabase<MssqlDataSource>,
  overASqlServerQueryable: SqlServerDatabase,
  sqlite: SqliteDatabase,
): string {
  void overAPool.reserve();
  void overASource.reserve();
  // @ts-expect-error -- a queryable that is no data source has no connection to lend
  void overAQueryable.reserve();
  // @ts-expect-error -- a queryable that is no data source has no connection to lend
  void overASqlServerQueryable.reserve();
  // @ts-expect-error -- one SQLite connection is one session
  const reserve: keyof typeof sqlite = 'reserve';
  return reserve;
}

test('the types give reserve only to a database over a data source: not over a plain queryable, and not on SQLite', () => {
  // Assert: the claims are the @ts-expect-error lines above, which the typecheck target proves.
  assert.equal(typeof reserveNeedsADataSource, 'function');
});
