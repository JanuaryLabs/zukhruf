import assert from 'node:assert/strict';

import type { FencingToken } from '@zukhruf/fencing';
import { describe, test } from '@zukhruf/parameterized-test';

import { Mutex } from '../mutex/mutex.ts';
import { label, longKey } from '../testing/contract/keys.ts';
import { subject as dockerEngine } from '../testing/subjects/docker-engine.ts';
import { subject as lockFile } from '../testing/subjects/lock-file.ts';
import { subject as mariadb } from '../testing/subjects/mariadb.ts';
import { subject as mysql } from '../testing/subjects/mysql.ts';
import { subject as postgres } from '../testing/subjects/postgres.ts';
import { subject as socket } from '../testing/subjects/socket.ts';
import { subject as sqlite } from '../testing/subjects/sqlite.ts';
import { subject as sqlserver } from '../testing/subjects/sqlserver.ts';
import { subject as ticketQueueFile } from '../testing/subjects/ticket-queue-file.ts';

// The stores whose fixture keeps its token counter: a new store over it keeps
// issuing newer tokens.
const stores = [
  dockerEngine,
  lockFile,
  ticketQueueFile,
  mariadb,
  mysql,
  postgres,
  socket,
  sqlite,
  sqlserver,
];

// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Durable tokens', () => {
  void describe.each(stores, (store) =>
    describe(
      `Single-process mutex with ${store.name}`,
      { todo: store.todo },
      () => {
        void test.each(['product:42', longKey], (key) =>
          test(`a new store over the same fixture keeps issuing newer tokens for resource name ${label(key)}`, async () => {
            // Arrange: one store instance holds the key once, then goes away (e.g. a restart).
            await using fixture = await store.fixture(process.env);
            let before: FencingToken;
            {
              await using previous = await store.open(fixture.location);
              before = await new Mutex(previous.store).acquire(
                key,
                async (lease) => lease.token,
              );
            }

            // Act: a fresh instance over the same fixture holds the key again.
            await using restarted = await store.open(fixture.location);
            const after = await new Mutex(restarted.store).acquire(
              key,
              async (lease) => lease.token,
            );

            // Assert: the restart did not reset the token sequence.
            assert.ok(
              after.isNewerThan(before),
              `The token after a restart (${after.value}) must be newer than before it (${before.value})`,
            );
          }),
        );
      },
    ),
  );
});
