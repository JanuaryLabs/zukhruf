// Claims that only the type checker sees (ADRs 0019 and 0020): the classes of
// ./mssql implement the driver-free ports of ./sqlserver. They hold when
// typecheck passes: each Equal must be true and each assignment must compile.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  SqlServerConnection,
  SqlServerDataSource,
  SqlServerTransaction,
} from '../sqlserver/index.ts';
import { MssqlDataSource, type MssqlTransaction } from './index.ts';

type Equal<A, B> =
  (<T>(given: T) => T extends A ? 1 : 2) extends <T>(
    given: T,
  ) => T extends B ? 1 : 2
    ? true
    : false;
const holds = <T extends true>(proof?: T): T | undefined => proof;

/** The type of what a transaction's work gets. */
type Work<Q extends { transaction: (work: never) => unknown }> = Parameters<
  Parameters<Q['transaction']>[0]
>[0];

void test('MssqlDataSource is a SqlServerDataSource of ./sqlserver, and its reserve gives a SqlServerConnection', () => {
  // The constructor loads no mssql and logs in nowhere (ADR 0018).
  const source: SqlServerDataSource = new MssqlDataSource({
    server: 'localhost',
  });
  holds<
    Equal<ReturnType<MssqlDataSource['reserve']>, Promise<SqlServerConnection>>
  >();
  assert.ok(source instanceof MssqlDataSource);
});

void test("the work of a SqlServerConnection's transaction gets a SqlServerTransaction, which streams, and MssqlTransaction is one", () => {
  holds<Equal<Work<SqlServerConnection>, SqlServerTransaction>>();
  holds<Equal<Work<SqlServerTransaction>, SqlServerTransaction>>();
  holds<Equal<Work<MssqlDataSource>, MssqlTransaction>>();
  const transaction = (given: MssqlTransaction): SqlServerTransaction => given;
  assert.equal(typeof transaction, 'function');
});
