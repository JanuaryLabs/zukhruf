import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { Mutex } from '../mutex/mutex.ts';
import { uniqueKey } from '../testing/contract/keys.ts';
import { hold } from '../testing/hold.ts';
import { subject as store } from '../testing/subjects/mysql.ts';

// MysqlStore and MariadbStore put the database in the name of a lock, in one
// expression. A lock of Postgres and a row of SQL Server belong to one
// database by themselves.
describe('Databases with MysqlStore', () => {
  test('two stores in different databases on one server do not share a key', async () => {
    // Arrange: two databases on one server, and a holder of the key in the first.
    await using first = await store.fixture(process.env);
    await using second = await store.fixture(process.env);
    await using firstHost = await store.open(first.location);
    await using secondHost = await store.open(second.location);
    const key = uniqueKey();
    const holder = await hold(new Mutex(firstHost.store), key);
    try {
      // Act
      const other = await secondHost.store.tryAcquire(key);
      await using _lease = other;

      // Assert
      assert.ok(
        other,
        'A key held in one database must be free in another database of the same server',
      );
    } finally {
      await holder.release();
    }
  });
});
