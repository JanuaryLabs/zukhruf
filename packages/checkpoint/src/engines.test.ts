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

/** Whether a store of the engine `E` takes `Given` as its database; `any` is taken. */
type StoreTakes<E extends 'sqlite' | 'postgres' | 'sqlserver', Given> = [
  Given,
] extends [ConstructorParameters<typeof CheckpointStore<E>>[0]]
  ? true
  : false;

/** What `transaction()` of the database `D` hands its work. */
type TransactionOf<
  D extends { transaction: (work: never, ...rest: never[]) => unknown },
> = Parameters<Parameters<D['transaction']>[0]>[0];

test('a store takes a database over any queryable of its engine, and not the database of a transaction on any engine', () => {
  // Assert: `nx run checkpoint:typecheck` proves each value of these types. The
  // statements of a store over a transaction would run in the host's transaction.
  const taken: {
    overAPool: StoreTakes<'postgres', PostgresDatabase<NodePostgresQueryable>>;
    sqlite: StoreTakes<'sqlite', SqliteDatabase>;
    sqlserver: StoreTakes<'sqlserver', SqlServerDatabase>;
  } = { overAPool: true, sqlite: true, sqlserver: true };
  const refused: {
    postgres: StoreTakes<'postgres', TransactionOf<PostgresDatabase>>;
    sqlite: StoreTakes<'sqlite', TransactionOf<SqliteDatabase>>;
    sqlserver: StoreTakes<'sqlserver', TransactionOf<SqlServerDatabase>>;
  } = { postgres: false, sqlite: false, sqlserver: false };
  assert.deepEqual(Object.values(taken), [true, true, true]);
  assert.deepEqual(Object.values(refused), [false, false, false]);
});
