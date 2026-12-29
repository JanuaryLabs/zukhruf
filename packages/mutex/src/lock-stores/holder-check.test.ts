import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { Mutex } from '../mutex/mutex.ts';
import { subject as mysql } from '../testing/subjects/mysql.ts';
import { subject as postgres } from '../testing/subjects/postgres.ts';
import { subject as socket } from '../testing/subjects/socket.ts';
import { subject as sqlserver } from '../testing/subjects/sqlserver.ts';

// The rows of each test are the stores whose own query answers it.
// processes.test.ts looks at the holders of the stores with a file or a lease,
// and docker-engine-store.test.ts at those of DockerEngineStore.
// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Holder check', () => {
  void describe.each([mysql, postgres, socket], (store) =>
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
    }),
  );

  void describe.each([postgres, sqlserver], (store) =>
    describe(`Holder check with ${store.name}`, { todo: store.todo }, () => {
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
});
