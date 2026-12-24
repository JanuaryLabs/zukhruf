import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import type { Database, DatabaseTransaction } from './index.ts';
import type { PostgresDatabase } from './postgres.ts';
import type { SqliteDatabase } from './sqlite.ts';
import type { SqlServerDatabase } from './sqlserver.ts';

// `nx run database:typecheck` proves each line under `@ts-expect-error`: it
// fails when such a line compiles. The functions never run.
function aTransactionIsNoDatabase(
  postgres: PostgresDatabase,
  sqlServer: SqlServerDatabase,
  sqlite: SqliteDatabase,
): void {
  void postgres.transaction(async (transaction) => {
    // @ts-expect-error -- a transaction's database is no database: no store takes it
    const database: Database = transaction;
    // @ts-expect-error -- a transaction's database has no transaction: a nested unit joins with queryable.transaction
    const transact: keyof typeof transaction = 'transaction';
    // @ts-expect-error -- a transaction's database has no provision
    const provision: keyof typeof transaction = 'provision';
    // @ts-expect-error -- a transaction's database lends no connection
    const reserve: keyof typeof transaction = 'reserve';
    const joined: DatabaseTransaction = transaction;
    return [database, joined, transact, provision, reserve];
  });
  void sqlServer.transaction(async (transaction) => {
    // @ts-expect-error -- a transaction's database is no database: no store takes it
    const database: Database = transaction;
    // @ts-expect-error -- a transaction's database has no transaction: a nested unit joins with queryable.transaction
    const transact: keyof typeof transaction = 'transaction';
    // @ts-expect-error -- a transaction's database has no provision
    const provision: keyof typeof transaction = 'provision';
    // @ts-expect-error -- a transaction's database lends no connection
    const reserve: keyof typeof transaction = 'reserve';
    const joined: DatabaseTransaction = transaction;
    return [database, joined, transact, provision, reserve];
  });
  sqlite.transaction((transaction) => {
    // @ts-expect-error -- a transaction's database is no database: no store takes it
    const database: Database = transaction;
    // @ts-expect-error -- a transaction's database has no transaction
    const transact: keyof typeof transaction = 'transaction';
    // @ts-expect-error -- a transaction's database has no provision
    const provision: keyof typeof transaction = 'provision';
    const joined: DatabaseTransaction = transaction;
    return [database, joined, transact, provision];
  });
}

test('the types give the work of a transaction a database of its own type, with no transaction, provision or reserve, that is no Database', () => {
  // Assert: the claims are the @ts-expect-error lines above, which the typecheck target proves.
  assert.equal(typeof aTransactionIsNoDatabase, 'function');
});
