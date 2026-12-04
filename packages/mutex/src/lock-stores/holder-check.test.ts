import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { Mutex } from '../mutex/mutex.ts';
import type { Subject } from '../testing/contract/subject.ts';
import { subject as dockerEngine } from '../testing/subjects/docker-engine.ts';
import { subject as ipc } from '../testing/subjects/ipc.ts';
import { subject as lockFile } from '../testing/subjects/lock-file.ts';
import { subject as mariadb } from '../testing/subjects/mariadb.ts';
import { subject as memory } from '../testing/subjects/memory.ts';
import { subject as mysql } from '../testing/subjects/mysql.ts';
import { subject as postgres } from '../testing/subjects/postgres.ts';
import { subject as socket } from '../testing/subjects/socket.ts';
import { subject as sqlite } from '../testing/subjects/sqlite.ts';
import { subject as sqlserver } from '../testing/subjects/sqlserver.ts';
import { subject as thread } from '../testing/subjects/thread.ts';
import { subject as ticketQueueFile } from '../testing/subjects/ticket-queue-file.ts';

/**
 * The stores whose next token is the last + 1, so a look mints none. Not
 * DockerEngineStore: its tokens follow the clock of the engine, so the next
 * token is not the last + 1; its rule 'isHeld tells a held key from a free one
 * and creates nothing' proves that a look mints no rung.
 */
const lastPlusOne: Subject[] = [
  ipc,
  lockFile,
  ticketQueueFile,
  mariadb,
  memory,
  mysql,
  postgres,
  socket,
  sqlite,
  sqlserver,
  thread,
];

// Every store looks with isHeld.
// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Holder check', () => {
  void describe.each([dockerEngine, ...lastPlusOne], (store) =>
    describe(`Holder check with ${store.name}`, { todo: store.todo }, () => {
      test('a key reads as held only while a task holds it', async () => {
        // Arrange
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);

        // Act
        const before = await mutex.isHeld('report:daily');
        const during = await mutex.acquire('report:daily', () =>
          mutex.isHeld('report:daily'),
        );
        const after = await mutex.isHeld('report:daily');

        // Assert
        assert.deepEqual(
          { before, during, after },
          { before: false, during: true, after: false },
        );
      });

      test('a key answers for its own name, not for another key', async () => {
        // Arrange
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const daily = mutex.key('report:daily');
        const weekly = mutex.key('report:weekly');

        // Act
        const seen = await daily.run(async () => ({
          daily: await daily.isHeld(),
          weekly: await weekly.isHeld(),
        }));

        // Assert
        assert.deepEqual(seen, { daily: true, weekly: false });
      });
    }),
  );

  void describe.each(lastPlusOne, (store) =>
    describe(`Holder check with ${store.name}`, { todo: store.todo }, () => {
      test('looks take no fencing token', async () => {
        // Arrange
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const lookTwenty = async () => {
          for (let look = 0; look < 20; look++) {
            await mutex.isHeld('report:daily');
          }
        };

        // Act: look while the key is held, then while it is free, between two grants.
        const held = await mutex.acquire('report:daily', async ({ token }) => {
          await lookTwenty();
          return token;
        });
        await lookTwenty();
        const next = await mutex.acquire(
          'report:daily',
          async ({ token }) => token,
        );

        // Assert
        assert.equal(
          next.value,
          held.value + 1n,
          'Looks between two grants must take no token',
        );
      });
    }),
  );
});
