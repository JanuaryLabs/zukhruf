import assert from 'node:assert/strict';

import type { FencingToken } from '@zukhruf/fencing';
import { describe, test } from '@zukhruf/parameterized-test';

import { Mutex } from '../mutex/mutex.ts';
import { subject as lockFile } from '../testing/subjects/lock-file.ts';
import { subject as socket } from '../testing/subjects/socket.ts';

// LockFileStore counts in a file, as TicketQueueFileStore and SqliteStore do
// with the same code, and SocketStore counts terms. processes.test.ts proves
// the counters of the servers.
describe('Durable tokens', () => {
  void describe.each([lockFile, socket], (store) =>
    describe(`Single-process mutex with ${store.name}`, () => {
      test('a new store over the same fixture keeps issuing newer tokens', async () => {
        // Arrange: one store instance holds the key once, then goes away (e.g. a restart).
        await using fixture = await store.fixture(process.env);
        let before: FencingToken;
        {
          await using previous = await store.open(fixture.location);
          before = await new Mutex(previous.store).acquire(
            'product:42',
            async (lease) => lease.token,
          );
        }

        // Act: a fresh instance over the same fixture holds the key again.
        await using restarted = await store.open(fixture.location);
        const after = await new Mutex(restarted.store).acquire(
          'product:42',
          async (lease) => lease.token,
        );

        // Assert: the restart did not reset the token sequence.
        assert.ok(
          after.isNewerThan(before),
          `The token after a restart (${after.value}) must be newer than before it (${before.value})`,
        );
      });
    }),
  );
});
