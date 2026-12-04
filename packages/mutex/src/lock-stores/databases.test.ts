import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { Mutex } from '../mutex/mutex.ts';
import { uniqueKey } from '../testing/contract/keys.ts';
import { hold } from '../testing/hold.ts';
import { subject as mariadb } from '../testing/subjects/mariadb.ts';
import { subject as mysql } from '../testing/subjects/mysql.ts';
import { subject as postgres } from '../testing/subjects/postgres.ts';
import { subject as sqlserver } from '../testing/subjects/sqlserver.ts';

// The stores whose keys live in one database of a server.
// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Databases', () => {
  void describe.each([mariadb, mysql, postgres, sqlserver], (store) =>
    describe(`Databases with ${store.name}`, { todo: store.todo }, () => {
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
    }),
  );
});
