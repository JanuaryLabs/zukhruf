import assert from 'node:assert/strict';

import type { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import type { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { test } from '@zukhruf/parameterized-test';
import type { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { open } from '@zukhruf/sqlite-open';

import { CheckpointStore, ConsumerGroup, type Write } from './index.ts';

test('the write of each engine has the nature of its engine: an async SQLite write, a Postgres or SQL Server write that gives no promise, a store or a group of SQLite given as one of Postgres, and a store of any engine given as one of SQLite do not compile', () => {
  using connection = open(':memory:');
  const sqlite = new CheckpointStore(new SqliteDatabase(connection));

  const sqliteWrite: Write<'sqlite'> = () => undefined;
  const postgresWrite: Write<'postgres'> = async () => {};
  const sqlServerWrite: Write<'sqlserver'> = async () => {};
  // @ts-expect-error -- node:sqlite is synchronous, so a SQLite write gives no promise
  const asyncSqlite: Write<'sqlite'> = async () => {};
  // @ts-expect-error -- a Postgres write is async
  const syncPostgres: Write<'postgres'> = () => undefined;
  // @ts-expect-error -- a SQL Server write is async
  const syncSqlServer: Write<'sqlserver'> = () => undefined;
  const writes = [
    sqliteWrite,
    postgresWrite,
    sqlServerWrite,
    asyncSqlite,
    syncPostgres,
    syncSqlServer,
  ];
  // @ts-expect-error -- a store of SQLite is no store of Postgres
  const postgres: CheckpointStore<'postgres'> = sqlite;
  // @ts-expect-error -- a store of SQLite is no store of any engine
  const any: CheckpointStore<'sqlite' | 'postgres'> = sqlite;
  // @ts-expect-error -- a group of SQLite is no group of Postgres
  const group: ConsumerGroup<'postgres'> = new ConsumerGroup('copy', sqlite);
  const narrowed = (store: CheckpointStore<'sqlite' | 'postgres'>) => {
    // @ts-expect-error -- a store of any engine is no store of SQLite
    const one: CheckpointStore<'sqlite'> = store;
    return one;
  };
  const narrowedGroup = (group: ConsumerGroup<'sqlite' | 'postgres'>) => {
    // @ts-expect-error -- a group of any engine is no group of SQLite
    const one: ConsumerGroup<'sqlite'> = group;
    return one;
  };

  assert.equal(writes.length, 6);
  assert.equal(typeof narrowed, 'function');
  assert.equal(typeof narrowedGroup, 'function');
  assert.deepEqual([postgres, any, group.name], [sqlite, sqlite, 'copy']);
});

// `nx run checkpoint:typecheck` proves each line under `@ts-expect-error`: it
// fails when such a line compiles. The function never runs.
function aStoreTakesNoTransaction(
  postgres: PostgresDatabase,
  overAPool: PostgresDatabase<NodePostgresQueryable>,
  sqlServer: SqlServerDatabase,
  sqlite: SqliteDatabase,
): void {
  void new CheckpointStore(overAPool);
  void postgres.transaction(async (transaction) => {
    // @ts-expect-error -- its statements would run in the host's transaction
    void new CheckpointStore(transaction);
  });
  void sqlServer.transaction(async (transaction) => {
    // @ts-expect-error -- its statements would run in the host's transaction
    void new CheckpointStore(transaction);
  });
  sqlite.transaction((transaction) => {
    // @ts-expect-error -- its statements would run in the host's transaction
    void new CheckpointStore(transaction);
  });
}

test('a store takes a database over any queryable of its engine, and not the database of a transaction on any engine', () => {
  // Assert: the claims are the @ts-expect-error lines above, which the typecheck target proves.
  assert.equal(typeof aStoreTakesNoTransaction, 'function');
});
