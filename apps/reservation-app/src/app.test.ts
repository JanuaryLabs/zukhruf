import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';

import { startReservationApp } from './testing/reservation-app.ts';

describe('Reservation endpoint', () => {
  test('two requests to the reservation endpoint cannot both reserve the last item', async (t) => {
    // Arrange: the app as it starts, with one item.
    await using directory = await new TemporaryFiles().directory('app-test-');
    await using app = await startReservationApp({
      directory: directory.path,
      signal: t.signal,
    });

    // Act: both requests enter the reservation endpoint concurrently.
    const answers = await Promise.all([app.reserve(), app.reserve()]);

    // Assert: exactly one caller gets the item, whichever arrives first.
    assert.deepEqual(
      answers.toSorted((a, b) => a.status - b.status),
      [
        { status: 201, outcome: 'reserved' },
        { status: 409, outcome: 'sold-out' },
      ],
      'With one item available, exactly one request must get it, and the other must be told that the product sold out, not that its lock was stale',
    );
    assert.deepEqual(
      await app.reserve(),
      { status: 409, outcome: 'sold-out' },
      'The single available item must be consumed exactly once',
    );
  });

  test('a client that leaves while its reservation waits for the key reserves nothing', async (t) => {
    // Arrange: one item left, and another holder on the product's key.
    await using directory = await new TemporaryFiles().directory('app-test-');
    await using app = await startReservationApp({
      directory: directory.path,
      signal: t.signal,
    });
    const leave = new AbortController();
    {
      await using _holder = await app.holdKey();
      const left = assert.rejects(app.reserve(leave.signal), {
        name: 'AbortError',
      });
      const waiting = (count: number) =>
        waitFor(async () => assert.equal(await app.waiting(), count), {
          signal: t.signal,
        });
      await waiting(1);

      // Act: the client leaves while its reservation waits.
      leave.abort();
      await left;

      // Assert: the app ends the request at once, while the other holder still has the key.
      await waiting(0);
      assert.equal(await app.firstAnswer(), 499);
    }

    // Assert: the item is still there and the next caller gets the key. The
    // callers get the key in their order, so a reservation that still waited
    // for it would have taken the item first.
    assert.deepEqual(
      [await app.reserve(), await app.reserve()],
      [
        { status: 201, outcome: 'reserved' },
        { status: 409, outcome: 'sold-out' },
      ],
      'A client that left must neither consume the item nor keep the key',
    );
  });

  test('two app processes that share a directory reserve the last item only once', async (t) => {
    // Arrange: two copies of the app, each in its own process, over one stock with one item.
    await using directory = await new TemporaryFiles().directory('app-test-');
    const options = { directory: directory.path, signal: t.signal };
    await using first = await startReservationApp(options);
    await using second = await startReservationApp(options);

    // Act: both processes reserve at the same time.
    const started = performance.now();
    const answers = await Promise.all([first.reserve(), second.reserve()]);
    const elapsed = performance.now() - started;

    // Assert: the processes share the lock and the stock, so only one reservation succeeds.
    // Each request holds the key for 1 s, so a shared lock runs them one after the other.
    assert.ok(
      elapsed >= 1900,
      `Both requests finished in ${elapsed.toFixed(0)} ms; with a shared lock they take at least 2 s`,
    );
    assert.deepEqual(
      answers.map(({ status }) => status).toSorted((a, b) => a - b),
      [201, 409],
      'Across two app processes, exactly one request must return 201 and the other 409',
    );
    assert.deepEqual(
      await first.reserve(),
      { status: 409, outcome: 'sold-out' },
      'The single item must be consumed exactly once',
    );
  });
});
