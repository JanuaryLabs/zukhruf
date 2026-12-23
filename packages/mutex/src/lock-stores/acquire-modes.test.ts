import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';

import { createClock } from '@sinonjs/fake-timers';

import { describe, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { TestClock } from '@zukhruf/testing/clock';

import { Modes } from '../mutex/acquire-modes/modes.ts';
import { Mutex } from '../mutex/mutex.ts';
import type { Host, Subject } from '../testing/contract/subject.ts';
import { handOver } from '../testing/hand-over.ts';
import { hold } from '../testing/hold.ts';
import * as dockerEngine from '../testing/subjects/docker-engine.ts';
import * as ipc from '../testing/subjects/ipc.ts';
import * as lockFile from '../testing/subjects/lock-file.ts';
import * as mariadb from '../testing/subjects/mariadb.ts';
import * as memory from '../testing/subjects/memory.ts';
import * as mysql from '../testing/subjects/mysql.ts';
import * as postgres from '../testing/subjects/postgres.ts';
import * as socket from '../testing/subjects/socket.ts';
import * as sqlite from '../testing/subjects/sqlite.ts';
import * as sqlserver from '../testing/subjects/sqlserver.ts';
import * as thread from '../testing/subjects/thread.ts';
import * as ticketQueueFile from '../testing/subjects/ticket-queue-file.ts';
import { watch } from '../testing/watch.ts';

/** Another store over `location` hands a key over to `mutex` twice. */
async function twoHandovers<H extends Host>(
  store: Subject<H>,
  location: string,
  mutex: Mutex,
  signal: AbortSignal,
): Promise<void> {
  await using peer = await store.open(location);
  await handOver(
    { from: new Mutex(peer.store), to: mutex },
    { times: 2, signal },
  );
}

/** Every lock store: each acquire mode. */
function acquireModes<H extends Host>(store: Subject<H>): void {
  describe(`Acquire modes with ${store.name}`, { todo: store.todo }, () => {
    test('skipIfBusy gives up while another holder has the key, and does not run the task', async () => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holder = await hold(mutex, 'report:daily');
      let ran = false;

      try {
        // Act
        const result = await mutex.acquire(
          'report:daily',
          async () => {
            ran = true;
            return 'report';
          },
          { mode: Modes.skipIfBusy() },
        );

        // Assert
        assert.deepEqual(result, { acquired: false });
        assert.equal(ran, false, 'A skipped caller must not run its task');
      } finally {
        await holder.release();
      }
    });

    test('skipIfBusy acquires a free key and gives back the task value', async () => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);

      // Act
      const result = await mutex.acquire('report:daily', async () => 'report', {
        mode: Modes.skipIfBusy(),
      });

      // Assert
      assert.deepEqual(result, { acquired: true, value: 'report' });
    });

    test('skipIfBusy({ waitAtMost }) gives up after exactly the limit on its clock while the key stays busy', async (t) => {
      // Arrange: the limit runs on a fake clock; the lock store runs on real time.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holder = await hold(mutex, 'report:daily');
      const clock = createClock();

      try {
        const skipping = mutex.acquire('report:daily', async () => 'report', {
          mode: Modes.skipIfBusy({ waitAtMost: 100, clock }),
        });
        // The lock store answered that the key is busy, so the limit runs.
        await waitFor(() => assert.equal(clock.countTimers(), 1), {
          signal: t.signal,
        });

        // Act
        await clock.tickAsync(99);
        const limitsAt99 = clock.countTimers();
        await clock.tickAsync(1);

        // Assert
        assert.equal(limitsAt99, 1, 'The limit must not end before 100 ms');
        assert.deepEqual(await skipping, { acquired: false });
      } finally {
        await holder.release();
      }
    });

    test('skipIfBusy({ waitAtMost }) acquires when the key is released within the limit', async (t) => {
      // Arrange: the limit runs on a fake clock; the lock store runs on real time.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holder = await hold(mutex, 'report:daily');
      const clock = createClock();
      const attempt = mutex.acquire('report:daily', async () => 'report', {
        mode: Modes.skipIfBusy({ waitAtMost: 100, clock }),
      });
      // A body that fails first leaves the attempt at the server while the
      // fixture drops the database: its rejection must not take the place of
      // the body's error (#6760).
      attempt.catch(() => {});
      // The lock store answered that the key is busy, so the limit runs.
      await waitFor(() => assert.equal(clock.countTimers(), 1), {
        signal: t.signal,
      });

      // Act
      await clock.tickAsync(99);
      await holder.release();

      // Assert
      assert.deepEqual(await attempt, { acquired: true, value: 'report' });
    });

    test('a caller that gave up does not block the callers after it', async () => {
      // Arrange: a holder, a caller that gives up, and a caller that waits behind it.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holder = await hold(mutex, 'report:daily');
      const gaveUp = await mutex.acquire('report:daily', async () => 'report', {
        mode: Modes.skipIfBusy({ waitAtMost: 50, clock: globalThis }),
      });
      const waiter = mutex.acquire('report:daily', async () => 'report');
      // A body that fails after the release leaves the waiter at the server
      // through the teardown: its rejection must not take the place of the
      // body's error (#6760).
      waiter.catch(() => {});

      // Act
      await holder.release();

      // Assert
      assert.deepEqual(gaveUp, { acquired: false });
      assert.equal(
        await waiter,
        'report',
        'The waiting caller must get the key; the caller that gave up must not keep it',
      );
    });

    test("a key's default mode applies, and one call can override it", async (t) => {
      // Arrange: callers of this key skip by default.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const report = mutex.key('report:daily', { mode: Modes.skipIfBusy() });
      const holder = await hold(mutex, report.name);

      // Act: one caller uses the default, another overrides it and waits.
      const skipped = await report.run(async () => 'cron run');
      const waited = report.run(async () => 'admin run', {
        mode: Modes.wait(),
      });
      // A caller that asked later had its turn on a free key, so the store had the time to answer that this one is busy.
      await mutex.acquire('report:weekly', async () => {}, {
        signal: t.signal,
      });
      await holder.release();

      // Assert
      assert.deepEqual(skipped, { acquired: false });
      assert.equal(
        await waited,
        'admin run',
        'An override to wait must run the task and give its value',
      );
    });

    test('a waiting caller that cancels rejects with its reason, and the callers after it still get the key', async (t) => {
      // Arrange: a holder, a caller that will cancel, and a caller that waits.
      await using clock = new TestClock(t, 0);
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holder = await hold(mutex, 'report:daily');
      const cancel = new AbortController();
      const reason = new Error('cancelled');
      let ran = false;
      const cancelled = mutex.acquire(
        'report:daily',
        async () => {
          ran = true;
        },
        { signal: cancel.signal },
      );
      const next = mutex.acquire('report:daily', async () => 'next');
      // The finally sends `next` to the server just before the teardown, so a
      // body that fails first must not lose its error to `next`'s (#6760).
      next.catch(() => {});
      const watched = watch(cancelled);

      try {
        await twoHandovers(store, fixture.location, mutex, t.signal);
        // A store in memory hands a key over in one turn of the event loop, so the work of the next turns runs too.
        await clock.tick(0);
        assert.equal(watched.now.status, 'pending');
        assert.equal(ran, false, 'A waiting caller must not run its task');

        // Act
        cancel.abort(reason);

        // Assert
        await assert.rejects(cancelled, (error) => error === reason);
      } finally {
        await holder.release();
      }
      assert.equal(
        await next,
        'next',
        'The caller that cancelled must not keep the key from the caller after it',
      );
      assert.equal(ran, false, 'A caller that cancelled must not run its task');
    });

    test('skipIfBusy({ waitAtMost }) rejects with the reason when its caller cancels before the limit', async (t) => {
      // Arrange: the limit runs on a fake clock; the lock store runs on real time.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holder = await hold(mutex, 'report:daily');
      const clock = createClock();
      const cancel = new AbortController();
      const reason = new Error('cancelled');
      const attempt = mutex.acquire('report:daily', async () => 'report', {
        mode: Modes.skipIfBusy({ waitAtMost: 10_000, clock }),
        signal: cancel.signal,
      });
      const watched = watch(attempt);

      try {
        // The lock store answered that the key is busy, so the limit runs, or the attempt has settled.
        await waitFor(
          () => {
            if (watched.now.status === 'pending')
              assert.equal(clock.countTimers(), 1);
          },
          { signal: t.signal },
        );
        await twoHandovers(store, fixture.location, mutex, t.signal);
        await clock.tickAsync(9_999);
        assert.equal(watched.now.status, 'pending');

        // Act
        cancel.abort(reason);

        // Assert: a cancel is a rejection, not a mode that gave up.
        await assert.rejects(attempt, (error) => error === reason);
      } finally {
        await holder.release();
      }
    });

    test('skipIfBusy({ waitAtMost }) still gives up after the limit when its caller has a signal that does not abort', async () => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const holder = await hold(mutex, 'report:daily');

      try {
        // Act
        const result = await mutex.acquire(
          'report:daily',
          async () => 'report',
          {
            mode: Modes.skipIfBusy({ waitAtMost: 100, clock: globalThis }),
            signal: new AbortController().signal,
          },
        );

        // Assert
        assert.deepEqual(result, { acquired: false });
      } finally {
        await holder.release();
      }
    });

    test('a caller that already cancelled rejects in every mode, and leaves a free key free', async () => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const reason = new Error('cancelled');
      const signal = AbortSignal.abort(reason);
      let ran = false;
      const task = async () => {
        ran = true;
      };

      // Act
      const results = await Promise.allSettled([
        mutex.acquire('report:daily', task, { signal }),
        mutex.acquire('report:daily', task, { mode: Modes.wait(), signal }),
        mutex.acquire('report:daily', task, {
          mode: Modes.skipIfBusy(),
          signal,
        }),
        mutex.acquire('report:daily', task, {
          mode: Modes.skipIfBusy({ waitAtMost: 100, clock: globalThis }),
          signal,
        }),
      ]);

      // Assert
      assert.deepEqual(
        results.map(
          (result) => result.status === 'rejected' && result.reason === reason,
        ),
        [true, true, true, true],
      );
      assert.equal(ran, false, 'A caller that cancelled must not run its task');
      assert.deepEqual(
        await mutex.acquire('report:daily', async () => 'next', {
          mode: Modes.skipIfBusy(),
        }),
        { acquired: true, value: 'next' },
      );
    });

    test('one signal shared by many calls keeps no abort listeners after they finish', async () => {
      // Arrange: a free key, a busy key, and a skip with a limit, all with one signal.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const { signal } = new AbortController();
      await mutex.acquire('report:daily', async () => 'free', { signal });
      const holder = await hold(mutex, 'report:daily');
      const waited = mutex.acquire('report:daily', async () => 'waited', {
        signal,
      });

      // Act
      const skipped = await mutex.acquire(
        'report:daily',
        async () => 'skipped',
        {
          mode: Modes.skipIfBusy({ waitAtMost: 50, clock: globalThis }),
          signal,
        },
      );
      await holder.release();
      await waited;

      // Assert
      assert.deepEqual(skipped, { acquired: false });
      assert.equal(getEventListeners(signal, 'abort').length, 0);
    });
  });
}

// Every lock store.
// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Acquire modes', () => {
  for (const store of [
    dockerEngine,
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
  ])
    acquireModes(store.subject);
});
