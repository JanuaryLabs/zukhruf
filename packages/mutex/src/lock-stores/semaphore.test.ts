import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { untilAborted } from '@zukhruf/async';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { LeaseLostError } from '../index.ts';
import { Mutex } from '../mutex/mutex.ts';
import { Semaphore } from '../semaphore/semaphore.ts';
import { uniqueKey } from '../testing/contract/keys.ts';
import { childPrelude } from '../testing/contract/peers.ts';
import type {
  Host,
  Partitionable,
  SharedByProcesses,
  Subject,
} from '../testing/contract/subject.ts';
import { roundsFor, windowFor } from '../testing/contract/window.ts';
import { hold } from '../testing/hold.ts';
import { semaphoreUrl } from '../testing/module-urls.ts';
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
import { settle } from '../testing/timing.ts';
import { type Settlement, watch } from '../testing/watch.ts';

/** The name of the error that a call was refused with, or how it settled otherwise. */
const refusal = (settlement: Settlement<unknown>) =>
  settlement.status === 'rejected' && Error.isError(settlement.reason)
    ? settlement.reason.name
    : settlement.status;

/** Every lock store: one process, one Mutex. */
function everyStore<H extends Host>(store: Subject<H>): void {
  describe(`Semaphore with ${store.name}`, () => {
    test('a cancelled waiter rejects with the reason of its signal, holds nothing, and the next caller gets the freed permit', async (t) => {
      // Arrange: the one permit is held, and a waiter stands at the head of the line.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 1 });
      const holder = await semaphore.acquire({ signal: t.signal });
      const cancel = new AbortController();
      const waiter = semaphore
        .acquire({ signal: cancel.signal })
        .catch((error: unknown) => error);
      await waitFor(
        async () => assert.equal(await mutex.isHeld(`${name}/line`), true),
        { signal: t.signal },
      );
      const reason = new Error('cancelled');

      // Act
      cancel.abort(reason);
      const outcome = await waiter;

      // Assert
      assert.equal(
        outcome,
        reason,
        'The cancelled call must reject with the reason of its signal',
      );
      // The cancelled waiter must leave the line and take no permit; a grant
      // that comes after the cancel goes back a moment later.
      await waitFor(
        async () =>
          assert.deepEqual(
            {
              line: await mutex.isHeld(`${name}/line`),
              holders: await semaphore.holders(),
            },
            { line: false, holders: 1 },
          ),
        { signal: t.signal },
      );
      await holder[Symbol.asyncDispose]();
      // The next caller must get the permit that the holder gave back.
      const next = await untilAborted(
        semaphore.acquire({ signal: t.signal }),
        t.signal,
      );
      await next[Symbol.asyncDispose]();
    });

    test('a cancelled weighted waiter gives back each permit it took and leaves the line, so the next caller gets them', async (t) => {
      // Arrange: 2 of 3 permits are held, and a waiter for 2 holds the third while it waits.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 3 });
      await using holder = await semaphore.acquire({
        signal: t.signal,
        weight: 2,
      });
      const cancel = new AbortController();
      const waiter = semaphore
        .acquire({ signal: cancel.signal, weight: 2 })
        .catch((error: unknown) => error);
      await waitFor(async () => assert.equal(await semaphore.holders(), 3), {
        signal: t.signal,
      });
      // A store can show the third permit held before its grant reaches the
      // waiter, so the waiter is given the time to take it and wait for more.
      await delay(windowFor(store, settle));
      const reason = new Error('cancelled');

      // Act
      cancel.abort(reason);
      const outcome = await waiter;

      // Assert
      assert.equal(outcome, reason);
      // The cancelled waiter must give back the permit it took and leave the line.
      await waitFor(
        async () =>
          assert.deepEqual(
            {
              line: await mutex.isHeld(`${name}/line`),
              holders: await semaphore.holders(),
            },
            { line: false, holders: 2 },
          ),
        { signal: t.signal },
      );
      // The next caller must get the permit that the cancelled waiter gave back while the holder keeps its own.
      await using next = await untilAborted(
        semaphore.acquire({ signal: t.signal }),
        t.signal,
      );
      assert.equal(await semaphore.holders(), 3);
    });

    test('after many acquires cancelled at varied moments, no permit stays held and a try for every permit succeeds', async (t) => {
      // Arrange: each round, two holders of one permit each give them back at
      // the same moment while waiters cancel, at moments that vary by round.
      // Both permits free at once, so a waiter for one can be granted both.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 2 });
      const span = windowFor(store, 10);

      // Act
      for (let round = 0; round < roundsFor(store, 20); round++) {
        const holders = [
          await semaphore.acquire({ signal: t.signal }),
          await semaphore.acquire({ signal: t.signal }),
        ];
        const cancel = new AbortController();
        const waiters = [1, 2, 1].map(async (weight) => {
          const permit = await semaphore.acquire({
            signal: cancel.signal,
            weight,
          });
          await permit[Symbol.asyncDispose]();
        });
        await Promise.all([
          delay((round * 3) % span).then(() =>
            Promise.all(holders.map((holder) => holder[Symbol.asyncDispose]())),
          ),
          delay((round * 7) % span).then(() => cancel.abort()),
          Promise.allSettled(waiters),
        ]);
      }

      // Assert: a grant that came after its cancel goes back a moment later.
      await waitFor(
        async () => {
          assert.deepEqual(
            {
              line: await mutex.isHeld(`${name}/line`),
              holders: await semaphore.holders(),
            },
            { line: false, holders: 0 },
          );
          await using every = await semaphore.tryAcquire({ weight: 2 });
          assert.ok(every, 'A try for every permit must succeed');
        },
        { signal: t.signal },
      );
    });

    void test.each([0, -1, 1.5, Number.NaN, 3], (weight) =>
      test(`a weight of ${weight} out of 2 permits is refused at once with a RangeError, and takes nothing`, async (t) => {
        // Arrange: every permit is held and a waiter holds the line, so a call that reached the store would wait or be refused as busy.
        await using fixture = await store.fixture(process.env);
        await using host = store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const name = uniqueKey();
        const semaphore = new Semaphore({ mutex, name, permits: 2 });
        await using holder = await semaphore.acquire({
          signal: t.signal,
          weight: 2,
        });
        const cancel = new AbortController();
        const waiter = semaphore.acquire({ signal: cancel.signal });
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(async () => {
          cancel.abort();
          await assert.rejects(waiter, { name: 'AbortError' });
        });
        await waitFor(
          async () => assert.equal(await mutex.isHeld(`${name}/line`), true),
          { signal: t.signal },
        );

        // Act
        const acquired = watch(
          semaphore.acquire({ signal: cancel.signal, weight }),
        );
        const tried = watch(semaphore.tryAcquire({ weight }));
        await delay(windowFor(store, settle));

        // Assert
        assert.deepEqual(
          {
            acquired: refusal(acquired.now),
            tried: refusal(tried.now),
          },
          { acquired: 'RangeError', tried: 'RangeError' },
        );
        assert.equal(
          await semaphore.holders(),
          2,
          'A refused call must take no permit',
        );
      }),
    );

    test('a try for more permits than are free returns nothing, takes nothing, and leaves the line free', async (t) => {
      // Arrange: 2 of 3 permits are held.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 3 });
      await using holder = await semaphore.acquire({
        signal: t.signal,
        weight: 2,
      });

      // Act
      const tried = await semaphore.tryAcquire({ weight: 2 });

      // Assert
      assert.equal(tried, undefined);
      assert.deepEqual(
        {
          line: await mutex.isHeld(`${name}/line`),
          holders: await semaphore.holders(),
        },
        { line: false, holders: 2 },
        'A failed try must give back the permit it took and the line',
      );
      // The next caller must get the free permit.
      await using next = await untilAborted(
        semaphore.acquire({ signal: t.signal }),
        t.signal,
      );
    });

    void test.each(
      [
        { call: 'acquire', weight: undefined, held: 1 },
        { call: 'acquire', weight: 2, held: 2 },
        { call: 'acquire', weight: 3, held: 3 },
        { call: 'tryAcquire', weight: undefined, held: 1 },
        { call: 'tryAcquire', weight: 2, held: 2 },
        { call: 'tryAcquire', weight: 3, held: 3 },
      ] as const,
      ({ call, weight, held }) =>
        test(`${call} with weight ${weight} takes ${held} of 3 permits`, async (t) => {
          // Arrange
          await using fixture = await store.fixture(process.env);
          await using host = store.open(fixture.location);
          const mutex = new Mutex(host.store);
          const semaphore = new Semaphore({
            mutex,
            name: uniqueKey(),
            permits: 3,
          });

          // Act
          await using permit =
            call === 'acquire'
              ? await semaphore.acquire({ signal: t.signal, weight })
              : await semaphore.tryAcquire({ weight });

          // Assert
          assert.ok(permit);
          assert.equal(await semaphore.holders(), held);
        }),
    );

    test('callers of mixed weights that take and give back permits at once never hold more than the permits, and all finish', async (t) => {
      // Arrange: callers of 2 and 3 permits whose weights add up to one more
      // than the 9 permits, so whichever caller comes last finds free fewer
      // permits than its weight, but at least one.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const permits = 9;
      const semaphore = new Semaphore({ mutex, name: uniqueKey(), permits });
      const rounds = roundsFor(store, 10);
      // A caller works with its permit for longer than the grants of all the
      // callers take, so the holds overlap and a caller that wrongly enters
      // shows while the others hold.
      const work = () => delay(windowFor(store, settle * 4));
      let inUse = 0;
      const seen: number[] = [];

      // Act
      await untilAborted(
        Promise.all(
          [2, 3, 2, 3].map(async (weight) => {
            for (let round = 0; round < rounds; round++) {
              await using permit = await semaphore.acquire({
                signal: t.signal,
                weight,
              });
              inUse += weight;
              seen.push(inUse);
              await work();
              inUse -= weight;
            }
          }),
        ),
        t.signal,
      );

      // Assert
      assert.ok(
        Math.max(...seen) <= permits,
        `The callers held ${Math.max(...seen)} of ${permits} permits at once`,
      );
      assert.equal(seen.length, 4 * rounds, 'Every caller must finish');
    });

    test('a waiter gets a permit when a holder gives one back', async (t) => {
      // Arrange: the one permit is held, and a caller waits for it.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const semaphore = new Semaphore({
        mutex,
        name: uniqueKey(),
        permits: 1,
      });
      const holder = await semaphore.acquire({ signal: t.signal });
      const waiting = semaphore.acquire({ signal: t.signal });
      const waiter = watch(waiting);
      await delay(windowFor(store, settle));
      const whileHeld = waiter.now.status;

      // Act
      await holder[Symbol.asyncDispose]();

      // Assert
      assert.equal(
        whileHeld,
        'pending',
        'The waiter must wait while the permit is held',
      );
      // The waiter must get the permit that the holder gave back.
      await using permit = await untilAborted(waiting, t.signal);
    });

    test('disposing a permit of weight 3 gives back all 3', async (t) => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const semaphore = new Semaphore({
        mutex,
        name: uniqueKey(),
        permits: 3,
      });
      const permit = await semaphore.acquire({ signal: t.signal, weight: 3 });

      // Act
      await permit[Symbol.asyncDispose]();

      // Assert
      assert.equal(await semaphore.holders(), 0);
      await using every = await semaphore.tryAcquire({ weight: 3 });
      assert.ok(every, 'A try for every permit must succeed');
    });

    test('a try returns nothing while a caller waits, also while the head of the line holds part of its weight', async (t) => {
      // Arrange: 1 of 2 permits is held; a caller for 2 holds the line and the other permit while it waits.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 2 });
      const holder = await semaphore.acquire({ signal: t.signal });
      const waiting = semaphore.acquire({ signal: t.signal, weight: 2 });
      await waitFor(async () => assert.equal(await semaphore.holders(), 2), {
        signal: t.signal,
      });

      // Act
      const tried = await semaphore.tryAcquire();
      await holder[Symbol.asyncDispose]();

      // Assert
      assert.equal(tried, undefined);
      // The waiter must get both permits once the holder gives its permit back.
      await using head = await untilAborted(waiting, t.signal);
      assert.equal(await semaphore.holders(), 2);
    });

    test('a try returns nothing while the line is held, even with every permit free', async (t) => {
      // Arrange: the key `<name>/line` (ADR 0038) is held through the mutex,
      // as by a caller at the head of the line: a real caller at the head
      // takes every free permit, so only this hold shows a free permit beside
      // a held line.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 2 });
      const line = await hold(mutex, `${name}/line`);
      try {
        // Act
        const tried = await semaphore.tryAcquire();

        // Assert
        assert.deepEqual(
          { tried, holders: await semaphore.holders() },
          { tried: undefined, holders: 0 },
        );
      } finally {
        await line.release();
      }
    });

    test('a head of the line that asks for 2 is served before a later caller for 1, and keeps the permit that frees first', async (t) => {
      // Arrange: both permits are held; a caller for 2 waits at the head of the line, and a later caller for 1 waits behind it.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 2 });
      const first = await semaphore.acquire({ signal: t.signal });
      const second = await semaphore.acquire({ signal: t.signal });
      const heavyAcquire = semaphore.acquire({ signal: t.signal, weight: 2 });
      const heavy = watch(heavyAcquire);
      await waitFor(
        async () => assert.equal(await mutex.isHeld(`${name}/line`), true),
        { signal: t.signal },
      );
      const lightAcquire = semaphore.acquire({ signal: t.signal });
      const light = watch(lightAcquire);

      // Act: one permit frees, and the head takes it.
      await first[Symbol.asyncDispose]();
      await waitFor(async () => assert.equal(await semaphore.holders(), 2), {
        signal: t.signal,
      });
      await delay(windowFor(store, settle));
      const afterOne = {
        heavy: heavy.now.status,
        light: light.now.status,
        holders: await semaphore.holders(),
      };
      await second[Symbol.asyncDispose]();
      const heavyPermit = await untilAborted(heavyAcquire, t.signal);
      await delay(windowFor(store, settle));
      const lightWhileHeavyHolds = light.now.status;
      await heavyPermit[Symbol.asyncDispose]();

      // Assert
      assert.deepEqual(
        afterOne,
        { heavy: 'pending', light: 'pending', holders: 2 },
        'The head must keep the freed permit, and the later caller must not take it',
      );
      assert.equal(lightWhileHeavyHolds, 'pending');
      // The later caller must get a permit once the head gives its permits back.
      await using lightPermit = await untilAborted(lightAcquire, t.signal);
    });
  });
}

/** A store whose fencing token grows by one with each grant, of the key or of any key of the store. */
function countedGrants<H extends Host>(store: Subject<H>): void {
  describe(`Semaphore looks with ${store.name}`, () => {
    test('holders counts the held permits, and a look takes no permit key', async (t) => {
      // Arrange: 1 of 3 permits is held, so two permit keys are free while holders looks.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 3 });
      const before = await semaphore.holders();
      await using one = await semaphore.acquire({ signal: t.signal });
      // Each grant mints a newer fencing token (ADR 0003), so a free permit
      // key granted right before and right after the looks gets tokens one
      // apart only when nothing took a key between them.
      const tokenOf = (key: string) =>
        mutex.acquire(key, async (lease) => lease.token, { signal: t.signal });
      const free = `${name}/permit/2`;
      const first = await tokenOf(free);

      // Act
      const looks = [];
      for (let look = 0; look < 20; look++)
        looks.push(await semaphore.holders());

      // Assert
      const next = await tokenOf(free);
      // A permit whose key the store lost would also count one less.
      assert.deepEqual(
        {
          before,
          looks: new Set(looks),
          grantsBetween: next.value - first.value - 1n,
          lost: one.signal.aborted,
        },
        { before: 0, looks: new Set([1]), grantsBetween: 0n, lost: false },
      );
    });
  });
}

/** A store that beats a heartbeat to its server, and can be cut off from it. */
function leaseLoss<H extends Host>(
  store: Subject<H>,
  partitionable: Partitionable,
): void {
  describe(`Semaphore lease loss with ${store.name}`, () => {
    void test.each([1, 2], (weight) =>
      test(`a permit of weight ${weight} whose keys the store loses aborts its signal with LeaseLostError`, async (t) => {
        // Arrange: the store reaches the server through a proxy, and a permit holds its keys.
        await using fixture = await store.fixture(process.env);
        const clock = createClock();
        await using cut = await partitionable.partitionable(
          fixture.location,
          clock,
        );
        const semaphore = new Semaphore({
          mutex: new Mutex(cut.store),
          name: uniqueKey(),
          permits: 2,
        });
        const permit = await semaphore.acquire({ signal: t.signal, weight });
        cut.partition();
        // The next heartbeat of each key waits one interval on the clock.
        await waitFor(() => assert.equal(clock.countTimers(), weight), {
          signal: t.signal,
        });

        // Act: the heartbeats ask, the partition holds the answers, and their time limits pass.
        await clock.tickAsync(partitionable.heartbeatInterval);
        // The time limit of each heartbeat waits on the clock.
        await waitFor(() => assert.equal(clock.countTimers(), weight), {
          signal: t.signal,
        });
        await clock.tickAsync(partitionable.heartbeatInterval);

        // Assert
        assert.ok(
          permit.signal.reason instanceof LeaseLostError,
          `The permit's signal must abort with LeaseLostError, not ${String(permit.signal.reason)}`,
        );
        await permit[Symbol.asyncDispose]();
      }),
    );
  });
}

/**
 * A store whose key is lost two heartbeat intervals after its last answered
 * heartbeat, each key on its own session with its own heartbeat.
 */
function oneKeyLoss<H extends Host>(
  store: Subject<H>,
  partitionable: Partitionable,
): void {
  describe(`Semaphore loss of one key with ${store.name}`, () => {
    void test.each(['first', 'last'] as const, (lost) =>
      test(`a permit of weight 2 aborts its signal with LeaseLostError when the store loses only the key it took ${lost}`, async (t) => {
        // Arrange: the permit takes one key at once and the other half a
        // heartbeat interval later, from a holder over a store that is never
        // cut off, so the heartbeats of its two keys come at different times.
        await using fixture = await store.fixture(process.env);
        await using host = store.open(fixture.location);
        const clock = createClock();
        await using cut = await partitionable.partitionable(
          fixture.location,
          clock,
        );
        const interval = partitionable.heartbeatInterval;
        const name = uniqueKey();
        const semaphore = new Semaphore({
          mutex: new Mutex(cut.store),
          name,
          permits: 2,
        });
        const other = await new Semaphore({
          mutex: new Mutex(host.store),
          name,
          permits: 2,
        }).acquire({ signal: t.signal });
        const acquiring = semaphore.acquire({ signal: t.signal, weight: 2 });
        // The heartbeats of the line key and of the key taken first wait on the clock from its start.
        await waitFor(() => assert.equal(clock.countTimers(), 2), {
          signal: t.signal,
        });
        await clock.tickAsync(interval / 2);
        await other[Symbol.asyncDispose]();
        const permit = await untilAborted(acquiring, t.signal);

        // Act
        if (lost === 'first') {
          // The key taken first misses its first heartbeat, at 1 interval, and is lost at 2; the other is lost at 2.5.
          cut.partition();
          await clock.tickAsync(interval * 1.5);
        } else {
          // The key taken first answers its first heartbeat, at 1 interval, before the cut, so the other is lost first, at 2.5.
          await clock.tickAsync(interval / 2);
          await semaphore.holders();
          cut.partition();
          await clock.tickAsync(interval * 1.5);
        }
        const aborted = permit.signal.reason;
        // Both keys are lost before the permit goes back, so its release never waits on the cut connection.
        await clock.tickAsync(interval * 2);
        await permit[Symbol.asyncDispose]();

        // Assert
        assert.ok(
          aborted instanceof LeaseLostError,
          `The permit's signal must abort with LeaseLostError, not ${String(aborted)}`,
        );
      }),
    );
  });
}

/** A store that gives a busy key to its waiters in the order they asked. */
function firstCome<H extends Host>(store: Subject<H>): void {
  describe(`Semaphore order with ${store.name}`, () => {
    test('waiters get permits in the order they called', async (t) => {
      // Arrange: the one permit is held, and three callers wait, one after the other.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const semaphore = new Semaphore({
        mutex,
        name: uniqueKey(),
        permits: 1,
      });
      const holder = await semaphore.acquire({ signal: t.signal });
      const granted: string[] = [];
      const waiters = [];
      for (const name of ['first', 'second', 'third']) {
        waiters.push(
          semaphore.acquire({ signal: t.signal }).then(async (permit) => {
            granted.push(name);
            await permit[Symbol.asyncDispose]();
          }),
        );
        // Each caller asks only once the one before it waits.
        await delay(windowFor(store, settle));
      }

      // Act
      await holder[Symbol.asyncDispose]();
      await untilAborted(Promise.all(waiters), t.signal);

      // Assert
      assert.deepEqual(granted, ['first', 'second', 'third']);
    });
  });
}

/** A store whose child processes share its locks. */
function processes<H extends Host>(
  store: Subject<H>,
  sharing: SharedByProcesses<H>,
): void {
  /** Source of a child with `semaphore` in scope: a semaphore of `permits` named `name` over the store at `location`. */
  const semaphoreIn = (location: string, name: string, permits: number) => `
    ${childPrelude(sharing.module, location)}
    import { Semaphore } from ${JSON.stringify(semaphoreUrl.href)};
    setInterval(() => {}, 1000);
    const semaphore = new Semaphore({ mutex, name: ${JSON.stringify(name)}, permits: ${permits} });
  `;

  describe(`Semaphore across processes with ${store.name}`, () => {
    test('callers in three processes share one bound of 2 permits', async (t) => {
      // Arrange: this process holds one permit, and a child holds the other.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 2 });
      const mine = await semaphore.acquire({ signal: t.signal });
      // The child must hold its permit.
      await using holder = await new NodeCommand(
        `
          ${semaphoreIn(fixture.location, name, 2)}
          await semaphore.acquire({ signal: undefined });
          process.send({ type: 'entered' });
        `,
        { name: 'holder', env: process.env, clock: globalThis },
      ).start({
        ready: { message: 'entered' },
        admit: (child) => sharing.admit(host, child),
        signal: t.signal,
      });

      // Act: a third process tries, then waits.
      // The third process must report its try.
      await using late = await new NodeCommand(
        `
          ${semaphoreIn(fixture.location, name, 2)}
          const tried = await semaphore.tryAcquire();
          process.send({ type: 'tried', took: tried !== undefined });
          await semaphore.acquire({ signal: undefined });
          process.send({ type: 'entered' });
        `,
        { name: 'late', env: process.env, clock: globalThis },
      ).start({
        ready: { message: 'tried' },
        admit: (child) => sharing.admit(host, child),
        signal: t.signal,
      });
      await delay(windowFor(store, settle));
      const enteredWhileFull = late.messages.some(
        (message) => message.type === 'entered',
      );
      const mineLost = mine.signal.aborted;
      await mine[Symbol.asyncDispose]();

      // Assert: a permit whose key the store lost would also let the third in.
      assert.deepEqual(
        {
          took: late.messages.find((message) => message.type === 'tried')?.took,
          enteredWhileFull,
          mineLost,
        },
        { took: false, enteredWhileFull: false, mineLost: false },
        'A third holder must wait while two processes hold both permits',
      );
      // The third process must get the permit that this process gave back.
      await late.next('entered', { signal: t.signal });
    });

    test('a killed holder process gives its permit back, and a waiter in another process gets it', async (t) => {
      // Arrange: a child holds the one permit and never gives it back, and this process waits at the head of the line.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 1 });
      // The child must hold the permit.
      await using holder = await new NodeCommand(
        `
          ${semaphoreIn(fixture.location, name, 1)}
          await semaphore.acquire({ signal: undefined });
          process.send({ type: 'entered' });
        `,
        { name: 'holder', env: process.env, clock: globalThis },
      ).start({
        ready: { message: 'entered' },
        admit: (child) => sharing.admit(host, child),
        signal: t.signal,
      });
      const waiter = semaphore.acquire({ signal: t.signal });
      await waitFor(
        async () => assert.equal(await mutex.isHeld(`${name}/line`), true),
        { signal: t.signal },
      );
      // The waiter has found the permit busy and waits for it, so only a
      // waiter that sees the permit free later gets it.
      await delay(windowFor(store, settle));

      // Act
      holder.process.signal('SIGKILL');
      await holder.process.ended;

      // Assert: the waiter must get the permit of the killed holder.
      await using permit = await untilAborted(waiter, t.signal);
      assert.equal(await semaphore.holders(), 1);
    });

    test('a killed head of the line, holding part of its weight, gives back the line and its permits, and the next caller proceeds', async (t) => {
      // Arrange: this process holds 1 of 2 permits; a child asks for 2, so it holds the line and the other permit while it waits.
      await using fixture = await store.fixture(process.env);
      await using host = store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 2 });
      await using held = await semaphore.acquire({ signal: t.signal });
      // The child must start its acquire.
      await using head = await new NodeCommand(
        `
          ${semaphoreIn(fixture.location, name, 2)}
          void semaphore.acquire({ signal: undefined, weight: 2 });
          process.send({ type: 'started' });
        `,
        { name: 'head', env: process.env, clock: globalThis },
      ).start({
        ready: { message: 'started' },
        admit: (child) => sharing.admit(host, child),
        signal: t.signal,
      });
      await waitFor(
        async () =>
          assert.deepEqual(
            {
              line: await mutex.isHeld(`${name}/line`),
              holders: await semaphore.holders(),
            },
            { line: true, holders: 2 },
          ),
        { signal: t.signal },
      );

      // Act
      head.process.signal('SIGKILL');
      await head.process.ended;

      // Assert: the next caller must get the line and the permit of the killed head.
      await using next = await untilAborted(
        semaphore.acquire({ signal: t.signal }),
        t.signal,
      );
      // A lost lease of this process's own permit would also free a permit.
      assert.deepEqual(
        { holders: await semaphore.holders(), heldLost: held.signal.aborted },
        { holders: 2, heldLost: false },
      );
    });
  });
}

// The number of permits is checked before any store is used, so one store is enough.
describe('Semaphore permits', () => {
  void test.each(
    [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY],
    (permits) =>
      test(`a semaphore of ${permits} permits is refused with a RangeError`, () => {
        // Arrange
        const mutex = new Mutex(memory.openInProcess());

        // Act
        const build = () =>
          new Semaphore({ mutex, name: uniqueKey(), permits });

        // Assert
        assert.throws(build, RangeError);
      }),
  );
});

// Every lock store.
// The rows run one after another: with every row at once, the server-backed
// rows time out on CI's 4-processor runner (#6567).
describe('Semaphore', () => {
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
    everyStore(store.subject);
});

// Every lock store but DockerEngineStore: its token is at least the time its
// claim was made, in microseconds, so two grants a moment apart differ by the
// time between them, not by the grants between them.
describe('Semaphore looks', () => {
  for (const store of [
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
    countedGrants(store.subject);
});

// The stores whose child processes share their locks: all but MemoryStore and
// ThreadStore.
describe('Semaphore across processes', () => {
  for (const store of [
    dockerEngine,
    ipc,
    lockFile,
    ticketQueueFile,
    mariadb,
    mysql,
    postgres,
    socket,
    sqlite,
    sqlserver,
  ])
    processes(store.subject, store.sharing);
});

// The stores that beat a heartbeat to their server and can be cut off from
// it. The rows run one after another, as in sessions.test.ts (#6567).
describe('Semaphore lease loss', () => {
  for (const store of [dockerEngine, mariadb, mysql, postgres, sqlserver])
    leaseLoss(store.subject, store.partitionable);
});

// The stores whose keys each beat their own heartbeat on a session of the
// server, and whose waiters wait on the server. Not DockerEngineStore and
// SqlServerStore: their waiters wait on the store's clock (SqlServerStore
// tries again each heartbeat interval, and DockerEngineStore's wait for the
// removal of a claim lasts at most one interval), so the fake clock of this
// test moves the waiter too, and the staged times of the two keys do not hold.
// Their loss of every key of a permit is in 'Semaphore lease loss'.
describe('Semaphore loss of one key', () => {
  for (const store of [mariadb, mysql, postgres])
    oneKeyLoss(store.subject, store.partitionable);
});

// The stores that give a busy key in the order of the calls, as the README's
// table of lock stores says; this test runs in one process, so the stores
// whose order holds in one process count. Not LockFileStore and
// DockerEngineStore: no order. Not MariadbStore, MysqlStore and
// PostgresStore: the order is the server's lock queue, which promises none.
describe('Semaphore order', () => {
  for (const store of [
    ipc,
    memory,
    socket,
    sqlite,
    sqlserver,
    thread,
    ticketQueueFile,
  ])
    firstCome(store.subject);
});
