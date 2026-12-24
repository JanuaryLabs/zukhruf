import assert from 'node:assert/strict';

import { Latch, untilAborted } from '@zukhruf/async';
import type { Lease } from '@zukhruf/lease';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import type { Permit } from '../index.ts';
import type { FifoLockStore } from '../mutex/lock-store.ts';
import { Mutex } from '../mutex/mutex.ts';
import { Semaphore } from '../semaphore/semaphore.ts';
import { uniqueKey } from '../testing/contract/keys.ts';
import { childPrelude } from '../testing/contract/peers.ts';
import type {
  Host,
  SharedByProcesses,
  Subject,
} from '../testing/contract/subject.ts';
import { roundsFor } from '../testing/contract/window.ts';
import { hold } from '../testing/hold.ts';
import { mutexUrl, semaphoreUrl } from '../testing/module-urls.ts';
import * as ipc from '../testing/subjects/ipc.ts';
import * as memory from '../testing/subjects/memory.ts';
import * as socket from '../testing/subjects/socket.ts';
import * as thread from '../testing/subjects/thread.ts';
import * as ticketQueueFile from '../testing/subjects/ticket-queue-file.ts';
import { pollInterval } from '../testing/timing.ts';
import { type Settlement, watch } from '../testing/watch.ts';
import type { DockerEngineStore } from './docker/index.ts';
import type {
  LockFileStore,
  TicketQueueFileStore,
} from './file-system/index.ts';
import type { IpcLockCoordinator, IpcStore } from './ipc/index.ts';
import type { MariadbStore } from './mariadb/index.ts';
import type { MemoryStore } from './memory/index.ts';
import type { MysqlStore } from './mysql/index.ts';
import type { PostgresStore } from './postgres/index.ts';
import type { SocketStore } from './socket/index.ts';
import type { SqliteStore } from './sqlite/index.ts';
import type { SqlServerStore } from './sqlserver/index.ts';
import type { ThreadLockCoordinator, ThreadStore } from './thread/index.ts';

const socketStoreUrl = new URL('./socket/index.ts', import.meta.url);

/** A lock store open in this thread that gives a busy key in first-come order (ADR 0041). */
type FifoHost = Host<FifoLockStore>;

/** The name of the error that a call was refused with, or how it settled otherwise. */
const refusal = (settlement: Settlement<unknown>) =>
  settlement.status === 'rejected' && Error.isError(settlement.reason)
    ? settlement.reason.name
    : settlement.status;

/** How many callers wait in the line of each permit key of the semaphore `name`, in the order of the keys (ADR 0038). */
const waitingForPermits = (
  mutex: Mutex<FifoLockStore>,
  name: string,
  permits: number,
) =>
  Promise.all(
    Array.from({ length: permits }, (_, index) =>
      mutex.waiting(`${name}/permit/${index}`),
    ),
  );

/** One round of holders that give their permits back while waiters cancel. */
interface Round {
  /** Both holders give their permits back; resolves once the store has them. */
  giveBack: () => Promise<unknown>;
  cancel: () => void;
  /** Resolves once the head of the line waits for both permits. */
  headWaits: () => Promise<void>;
  /** Resolves once the head waits for both permits and every other waiter stands behind it, so both permits can come to the head at once. */
  allWait: () => Promise<void>;
  /** Resolves once a waiter has its permit. */
  granted: () => Promise<unknown>;
}

/** The orders in which the give-back, the grants and the cancel of a round can meet. */
const orders: Array<(round: Round) => Promise<unknown>> = [
  async ({ giveBack, cancel }) => {
    cancel();
    await giveBack();
  },
  async ({ giveBack, cancel, headWaits }) => {
    await headWaits();
    cancel();
    await giveBack();
  },
  async ({ giveBack, cancel, allWait }) => {
    await allWait();
    const givenBack = giveBack();
    cancel();
    await givenBack;
  },
  async ({ giveBack, cancel, allWait, granted }) => {
    await allWait();
    const givenBack = giveBack();
    await granted();
    cancel();
    await givenBack;
  },
  async ({ giveBack, cancel, allWait }) => {
    await allWait();
    await giveBack();
    cancel();
  },
  async ({ giveBack, cancel, granted }) => {
    const givenBack = giveBack();
    await granted();
    cancel();
    await givenBack;
  },
];

/** Every lock store: one process, one Mutex. */
function everyStore<H extends FifoHost>(store: Subject<H>): void {
  describe(`Semaphore with ${store.name}`, { todo: store.todo }, () => {
    test('a cancelled waiter rejects with the reason of its signal, holds nothing, and the next caller gets the freed permit', async (t) => {
      // Arrange: the one permit is held, and a waiter stands at the head of the line.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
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
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 3 });
      await using _holder = await semaphore.acquire({
        signal: t.signal,
        weight: 2,
      });
      const cancel = new AbortController();
      const waiter = semaphore
        .acquire({ signal: cancel.signal, weight: 2 })
        .catch((error: unknown) => error);
      const waiting = watch(waiter);
      // A store can show the third permit held before its grant reaches the
      // waiter; the waiter waits for the other two only once it has the third.
      await waitFor(
        async () => {
          if (waiting.now.status !== 'pending') return;
          assert.deepEqual(await waitingForPermits(mutex, name, 3), [1, 1, 0]);
        },
        { signal: t.signal },
      );
      assert.equal(await semaphore.holders(), 3);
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
      await using _next = await untilAborted(
        semaphore.acquire({ signal: t.signal }),
        t.signal,
      );
      assert.equal(await semaphore.holders(), 3);
    });

    test('after many acquires cancelled at varied moments, no permit stays held and a try for every permit succeeds', async (t) => {
      // Arrange: each round, two holders of one permit each give them back at
      // the same moment while waiters cancel, in an order that varies by round.
      // Both permits free at once, so a waiter for one can be granted both.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 2 });

      // Act
      for (let round = 0; round < roundsFor(store, 20); round++) {
        const holders = [
          await semaphore.acquire({ signal: t.signal }),
          await semaphore.acquire({ signal: t.signal }),
        ];
        const cancel = new AbortController();
        const granted = new Latch();
        const waiters = [1, 2, 1].map(async (weight) => {
          const permit = await semaphore.acquire({
            signal: cancel.signal,
            weight,
          });
          granted.open();
          await permit[Symbol.asyncDispose]();
        });
        const order = orders[round % orders.length];
        if (order === undefined) throw new Error('There is no order to run');
        await Promise.all([
          order({
            giveBack: () =>
              Promise.all(
                holders.map((holder) => holder[Symbol.asyncDispose]()),
              ),
            cancel: () => cancel.abort(),
            headWaits: () =>
              waitFor(
                async () =>
                  assert.deepEqual(
                    await waitingForPermits(mutex, name, 2),
                    [1, 1],
                  ),
                { signal: t.signal, interval: pollInterval },
              ),
            allWait: () =>
              waitFor(
                async () =>
                  assert.deepEqual(
                    {
                      forPermits: await waitingForPermits(mutex, name, 2),
                      waiting: await semaphore.waiting(),
                    },
                    { forPermits: [1, 1], waiting: waiters.length },
                  ),
                { signal: t.signal, interval: pollInterval },
              ),
            granted: () => untilAborted(granted.wait(), t.signal),
          }),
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
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const name = uniqueKey();
        const semaphore = new Semaphore({ mutex, name, permits: 2 });
        await using _holder = await semaphore.acquire({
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
        const trying = semaphore.tryAcquire({ weight });
        const tried = watch(trying);
        // A call that is not refused stands in the line behind the waiter.
        await waitFor(
          async () =>
            assert.ok(
              acquired.now.status !== 'pending' ||
                (await semaphore.waiting()) === 2,
            ),
          { signal: t.signal },
        );
        await untilAborted(Promise.allSettled([trying]), t.signal);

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
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 3 });
      await using _holder = await semaphore.acquire({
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
      await using _next = await untilAborted(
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
        test(`${call} with weight ${String(weight)} takes ${held} of 3 permits`, async (t) => {
          // Arrange
          await using fixture = await store.fixture(process.env);
          await using host = await store.open(fixture.location);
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
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const permits = 9;
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits });
      const rounds = roundsFor(store, 10);
      const weights = [2, 3, 2, 3];
      let active = weights.length;
      let holding = 0;
      // A caller works with its permit until every caller that has rounds left
      // holds its permits, or the head of the line waits for a permit and the
      // rest wait behind it. So the holds overlap, and a caller that wrongly
      // enters shows while the others hold.
      const work = () =>
        waitFor(
          async () => {
            if (holding === active) return;
            const forPermits = await waitingForPermits(mutex, name, permits);
            const waiting = await semaphore.waiting();
            assert.ok(forPermits.some((callers) => callers > 0));
            assert.equal(holding + waiting, active);
          },
          { signal: t.signal, interval: pollInterval },
        );
      let inUse = 0;
      const seen: number[] = [];

      // Act
      await untilAborted(
        Promise.all(
          weights.map(async (weight) => {
            for (let round = 0; round < rounds; round++) {
              await using _permit = await semaphore.acquire({
                signal: t.signal,
                weight,
              });
              inUse += weight;
              holding++;
              seen.push(inUse);
              await work();
              inUse -= weight;
              holding--;
            }
            active--;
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
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 1 });
      const holder = await semaphore.acquire({ signal: t.signal });
      const waiting = semaphore.acquire({ signal: t.signal });
      const waiter = watch(waiting);
      await waitFor(
        async () =>
          assert.ok(
            waiter.now.status !== 'pending' ||
              (await mutex.waiting(`${name}/permit/0`)) === 1,
          ),
        { signal: t.signal },
      );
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
      await using _permit = await untilAborted(waiting, t.signal);
    });

    test('a permit that its holder gives back never aborts its signal, as a lease its holder releases', async (t) => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const semaphore = new Semaphore({
        mutex: new Mutex(host.store),
        name: uniqueKey(),
        permits: 2,
      });
      const permit = await semaphore.acquire({ signal: t.signal, weight: 2 });

      // Act
      await permit[Symbol.asyncDispose]();
      // The next holder of both keys has them, so every notice of the store about the give-back came before.
      await using _next = await semaphore.acquire({
        signal: t.signal,
        weight: 2,
      });

      // Assert: a host that stops its work on the signal would read a give-back as a lost permit.
      assert.equal(permit.signal.aborted, false);
    });

    test('disposing a permit of weight 3 gives back all 3', async (t) => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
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
      await using host = await store.open(fixture.location);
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
      await using _head = await untilAborted(waiting, t.signal);
      assert.equal(await semaphore.holders(), 2);
    });

    test('a try returns nothing while the line is held, even with every permit free', async () => {
      // Arrange: the key `<name>/line` (ADR 0038) is held through the mutex,
      // as by a caller at the head of the line: a real caller at the head
      // takes every free permit, so only this hold shows a free permit beside
      // a held line.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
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
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const name = uniqueKey();
      const semaphore = new Semaphore({ mutex, name, permits: 2 });
      const first = await semaphore.acquire({ signal: t.signal });
      const second = await semaphore.acquire({ signal: t.signal });
      const heavyAcquire = semaphore.acquire({ signal: t.signal, weight: 2 });
      const heavy = watch(heavyAcquire);
      await waitFor(
        async () =>
          assert.ok(
            heavy.now.status !== 'pending' ||
              (await waitingForPermits(mutex, name, 2)).includes(1),
          ),
        { signal: t.signal },
      );
      const lightAcquire = semaphore.acquire({ signal: t.signal });
      const light = watch(lightAcquire);
      // The head waits for each permit; the later caller waits behind it, or
      // wrongly beside it.
      await waitFor(
        async () => {
          if ([heavy, light].some(({ now }) => now.status !== 'pending'))
            return;
          const forPermits = await waitingForPermits(mutex, name, 2);
          const inLine = await mutex.waiting(`${name}/line`);
          const places = forPermits.reduce((sum, count) => sum + count, inLine);
          assert.ok(places >= 3, `The callers wait in ${places} lines`);
        },
        { signal: t.signal },
      );

      // Act: one permit frees, and the head takes it.
      await first[Symbol.asyncDispose]();
      await waitFor(async () => assert.equal(await semaphore.holders(), 2), {
        signal: t.signal,
      });
      const afterOne = {
        heavy: heavy.now.status,
        light: light.now.status,
        holders: await semaphore.holders(),
      };
      await second[Symbol.asyncDispose]();
      const served = await untilAborted(
        Promise.race([
          heavyAcquire.then(() => 'heavy'),
          lightAcquire.then(() => 'light'),
        ]),
        t.signal,
      );
      assert.equal(served, 'heavy', 'The head must be served first');
      const heavyPermit = await heavyAcquire;
      // The later caller is now the head, and waits for both permits.
      await waitFor(
        async () =>
          assert.ok(
            light.now.status !== 'pending' ||
              (await waitingForPermits(mutex, name, 2)).every(
                (callers) => callers === 1,
              ),
          ),
        { signal: t.signal },
      );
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
      await using _lightPermit = await untilAborted(lightAcquire, t.signal);
    });
  });
}

/** A store whose fencing token grows by one with each grant, of the key or of any key of the store. */
function countedGrants<H extends FifoHost>(store: Subject<H>): void {
  describe(`Semaphore looks with ${store.name}`, { todo: store.todo }, () => {
    test('holders counts the held permits, and a look takes no permit key', async (t) => {
      // Arrange: 1 of 3 permits is held, so two permit keys are free while holders looks.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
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

/** A store that gives a busy key to its waiters in the order they asked. */
function firstCome<H extends FifoHost>(store: Subject<H>): void {
  describe(`Semaphore order with ${store.name}`, { todo: store.todo }, () => {
    test('waiters get permits in the order they called', async (t) => {
      // Arrange: the one permit is held, and three callers wait, one after the other.
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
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
        await waitFor(
          async () => assert.equal(await semaphore.waiting(), waiters.length),
          { signal: t.signal },
        );
      }

      // Act
      await holder[Symbol.asyncDispose]();
      await untilAborted(Promise.all(waiters), t.signal);

      // Assert
      assert.deepEqual(granted, ['first', 'second', 'third']);
    });
  });
}

/** A store that gives a busy key to its waiters in the order they asked, across every process that shares it. */
function firstComeAcrossProcesses<H extends FifoHost>(
  store: Subject<H>,
  sharing: SharedByProcesses<H>,
): void {
  describe(
    `Semaphore order across processes with ${store.name}`,
    { todo: store.todo },
    () => {
      test('waiters in different processes get permits in the order they called, also two of one process before one of another', async (t) => {
        // Arrange: this process holds the one permit. Then 'first' and 'second'
        // wait in this process, 'third' in a child, and 'fourth' in this
        // process, each once the store counts the one before it as waiting.
        // Each holder gives its permit back only when the test says so, so
        // one holds at a time.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const name = uniqueKey();
        const semaphore = new Semaphore({ mutex, name, permits: 1 });
        const holder = await semaphore.acquire({ signal: t.signal });
        const here = (who: string) => {
          const acquiring = semaphore.acquire({ signal: t.signal });
          return {
            who,
            held: acquiring.then(() => who),
            release: async () => (await acquiring)[Symbol.asyncDispose](),
          };
        };
        const waitingAre = (count: number) =>
          waitFor(async () => assert.equal(await semaphore.waiting(), count), {
            signal: t.signal,
          });
        const first = here('first');
        await waitingAre(1);
        const second = here('second');
        await waitingAre(2);
        // The child must reach the store before it asks.
        await using child = await new NodeCommand(
          `
          ${childPrelude(sharing.module, fixture.location)}
          import { Semaphore } from ${JSON.stringify(semaphoreUrl.href)};
          const semaphore = new Semaphore({ mutex, name: ${JSON.stringify(name)}, permits: 1 });
          const release = Promise.withResolvers();
          process.on('message', (command) => {
            if (command.type === 'release') release.resolve();
          });
          await semaphore.holders();
          process.send({ type: 'asking' });
          const permit = await semaphore.acquire({ signal: undefined });
          process.send({ type: 'entered' });
          await release.promise;
          await permit[Symbol.asyncDispose]();
          process.send({ type: 'released' });
        `,
          { name: 'third', env: process.env, clock: globalThis },
        ).start({
          ready: { message: 'asking' },
          admit: (started) => sharing.admit(host, started),
          signal: t.signal,
        });
        const third = {
          who: 'third',
          held: child.next('entered', { signal: t.signal }).then(() => 'third'),
          release: async () => {
            child.send({ type: 'release' });
            await child.next('released', { signal: t.signal });
          },
        };
        await waitingAre(3);
        const fourth = here('fourth');
        await waitingAre(4);
        const waiting = [first, second, third, fourth];
        const granted: string[] = [];

        // Act
        await holder[Symbol.asyncDispose]();
        while (waiting.length > 0) {
          const who = await untilAborted(
            Promise.race(waiting.map((waiter) => waiter.held)),
            t.signal,
          );
          granted.push(who);
          const [turn] = waiting.splice(
            waiting.findIndex((waiter) => waiter.who === who),
            1,
          );
          if (turn === undefined) throw new Error(`${who} does not wait`);
          await turn.release();
        }

        // Assert
        assert.deepEqual(granted, ['first', 'second', 'third', 'fourth']);
      });
    },
  );
}

/** A store whose child processes share its locks. */
function processes<H extends FifoHost>(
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

  describe(
    `Semaphore across processes with ${store.name}`,
    { todo: store.todo },
    () => {
      test('callers in three processes share one bound of 2 permits', async (t) => {
        // Arrange: this process holds one permit, and a child holds the other.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        const mutex = new Mutex(host.store);
        const name = uniqueKey();
        const semaphore = new Semaphore({ mutex, name, permits: 2 });
        const mine = await semaphore.acquire({ signal: t.signal });
        // The child must hold its permit.
        await using _holder = await new NodeCommand(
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
        const lateEntered = () =>
          late.messages.some((message) => message.type === 'entered');
        await waitFor(
          async () =>
            assert.ok(
              lateEntered() ||
                (await waitingForPermits(mutex, name, 2)).every(
                  (callers) => callers === 1,
                ),
            ),
          { signal: t.signal },
        );
        const enteredWhileFull = lateEntered();
        const mineLost = mine.signal.aborted;
        await mine[Symbol.asyncDispose]();

        // Assert: a permit whose key the store lost would also let the third in.
        assert.deepEqual(
          {
            took: late.messages.find((message) => message.type === 'tried')
              ?.took,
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
        await using host = await store.open(fixture.location);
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
        const waiting = semaphore.acquire({ signal: t.signal });
        const waiter = watch(waiting);
        // The waiter has found the permit busy and waits for it, so only a
        // waiter that sees the permit free later gets it.
        await waitFor(
          async () =>
            assert.ok(
              waiter.now.status !== 'pending' ||
                (await mutex.waiting(`${name}/permit/0`)) === 1,
            ),
          { signal: t.signal },
        );
        assert.equal(waiter.now.status, 'pending');

        // Act
        holder.process.signal('SIGKILL');
        await holder.process.ended;

        // Assert: the waiter must get the permit of the killed holder.
        await using _permit = await untilAborted(waiting, t.signal);
        assert.equal(await semaphore.holders(), 1);
      });

      test('a killed head of the line, holding part of its weight, gives back the line and its permits, and the next caller proceeds', async (t) => {
        // Arrange: this process holds 1 of 2 permits; a child asks for 2, so it holds the line and the other permit while it waits.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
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
        await using _next = await untilAborted(
          semaphore.acquire({ signal: t.signal }),
          t.signal,
        );
        // A lost lease of this process's own permit would also free a permit.
        assert.deepEqual(
          { holders: await semaphore.holders(), heldLost: held.signal.aborted },
          { holders: 2, heldLost: false },
        );
      });
    },
  );
}

// The compiler checks these claims. Each function is compiled and never
// called, since a server store needs its server.
describe('Semaphore types', () => {
  test('a semaphore takes a mutex over each lock store that grants in first-come order across its reach, and a mutex over any other store does not compile', () => {
    // Arrange
    const options = { name: uniqueKey(), permits: 1 };

    // Act
    const admitted = [
      (mutex: Mutex<MemoryStore>) => new Semaphore({ mutex, ...options }),
      (mutex: Mutex<ThreadLockCoordinator>) =>
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex<ThreadStore>) => new Semaphore({ mutex, ...options }),
      (mutex: Mutex<IpcLockCoordinator>) =>
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex<IpcStore>) => new Semaphore({ mutex, ...options }),
      (mutex: Mutex<SocketStore>) => new Semaphore({ mutex, ...options }),
      (mutex: Mutex<TicketQueueFileStore>) =>
        new Semaphore({ mutex, ...options }),
    ];
    const refused = [
      (mutex: Mutex<LockFileStore>) =>
        // @ts-expect-error a freed lock file goes to whichever waiter polls first
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex<SqliteStore>) =>
        // @ts-expect-error its waiters in different processes poll the file
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex<PostgresStore>) =>
        // @ts-expect-error a waiter of another process can pass the second waiter of one process
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex<MysqlStore>) =>
        // @ts-expect-error MySQL leaves the order of GET_LOCK waiters undefined
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex<MariadbStore>) =>
        // @ts-expect-error MariaDB states no order of GET_LOCK waiters
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex<SqlServerStore>) =>
        // @ts-expect-error its waiters try again each heartbeat interval
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex<DockerEngineStore>) =>
        // @ts-expect-error a freed claim goes to whichever waiter creates its container first
        new Semaphore({ mutex, ...options }),
      (mutex: Mutex) =>
        // @ts-expect-error a mutex that names no store promises no order
        new Semaphore({ mutex, ...options }),
    ];

    // Assert
    assert.deepEqual(
      { admitted: admitted.length, refused: refused.length },
      { admitted: 7, refused: 8 },
    );
  });

  test('an acquire that does not say its signal does not compile, and a permit goes where a lease goes', () => {
    // Arrange
    const signalOf = (lease: Lease) => lease.signal;

    // Act
    const calls = [
      (semaphore: Semaphore) =>
        // @ts-expect-error the caller says whether it can cancel; `signal: undefined` waits until a permit frees
        semaphore.acquire({ weight: 1 }),
      (semaphore: Semaphore) =>
        semaphore.acquire({ signal: undefined, weight: 1 }),
      (permit: Permit) => signalOf(permit),
    ];

    // Assert
    assert.equal(calls.length, 3);
  });
});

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

// Each lock store that gives a busy key in first-come order across its
// reach (ADR 0041); a semaphore over any other store does not compile (see
// 'Semaphore types'). Not LockFileStore, SqliteStore and DockerEngineStore:
// a freed key goes to whichever waiter tries first. Not SqlServerStore: its
// waiters try again each heartbeat interval. Not MysqlStore and MariadbStore:
// neither server promises an order of GET_LOCK waiters. Not PostgresStore:
// only the first waiter of a process waits in the server's queue, so a waiter
// of another process passes the second waiter of a process (#6941 gives each
// a queue of its own).
describe('Semaphore', () => {
  for (const store of [ipc, memory, socket, thread, ticketQueueFile])
    everyStore<FifoHost>(store.subject);
});

describe('Semaphore looks', () => {
  for (const store of [ipc, memory, socket, thread, ticketQueueFile])
    countedGrants<FifoHost>(store.subject);
});

// The stores whose child processes share their locks: all but MemoryStore and
// ThreadStore.
describe('Semaphore across processes', () => {
  for (const store of [ipc, socket, ticketQueueFile])
    processes<FifoHost>(store.subject, store.sharing);
});

// This test runs in one process, so MemoryStore and ThreadStore count.
describe('Semaphore order', () => {
  for (const store of [ipc, memory, socket, thread, ticketQueueFile])
    firstCome<FifoHost>(store.subject);
});

// The stores whose child processes share their locks: all but MemoryStore and
// ThreadStore.
describe('Semaphore order across processes', () => {
  for (const store of [ipc, socket, ticketQueueFile])
    firstComeAcrossProcesses<FifoHost>(store.subject, store.sharing);
});

// Of the stores that a semaphore takes, only SocketStore loses a key of a
// holder that still runs, after a failover (ADR 0033). MemoryStore,
// ThreadStore, IpcStore and TicketQueueFileStore keep the key of a holder
// until it gives the key back or stops. These tests prove that a permit's
// signal follows the loss of its keys; SocketStore's own tests prove why the
// store loses a key.
describe('Semaphore lease loss with SocketStore', () => {
  test(
    'a permit whose key the store loses aborts its signal with LeaseLostError',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows cannot freeze a process with SIGSTOP'
          : false,
    },
    async (t) => {
      // Arrange: a leader process, and a holder process that holds the one permit.
      await using fixture = await socket.subject.fixture(process.env);
      const name = uniqueKey();
      const participant = (leaseDuration: number, body: string) => `
        import { Mutex } from ${JSON.stringify(mutexUrl.href)};
        import { Semaphore } from ${JSON.stringify(semaphoreUrl.href)};
        import { SocketStore } from ${JSON.stringify(socketStoreUrl.href)};
        const store = new SocketStore(${JSON.stringify(fixture.location)}, { clock: globalThis, leaseDuration: ${leaseDuration} });
        const semaphore = new Semaphore({ mutex: new Mutex(store), name: ${JSON.stringify(name)}, permits: 1 });
        setInterval(() => {}, 1000);
        ${body}
      `;
      // The first process to look leads.
      await using leader = await new NodeCommand(
        participant(
          15_000,
          `await semaphore.holders(); process.send({ type: 'leading' });`,
        ),
        { name: 'leader', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'leading' }, signal: t.signal });
      // The holder must take the permit.
      await using holder = await new NodeCommand(
        participant(
          500,
          `
            const permit = await semaphore.acquire({ signal: undefined });
            process.send({ type: 'entered' });
            await new Promise((resolve) => permit.signal.addEventListener('abort', resolve, { once: true }));
            process.send({ type: 'lost', reason: permit.signal.reason?.name });
          `,
        ),
        { name: 'holder', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'entered' }, signal: t.signal });

      // Act: the holder freezes, the leader dies, and this process leads and takes the permit.
      holder.process.signal('SIGSTOP');
      try {
        leader.process.signal('SIGKILL');
        await leader.process.ended;
        await using host = await socket.subject.open(fixture.location);
        const semaphore = new Semaphore({
          mutex: new Mutex(host.store),
          name,
          permits: 1,
        });
        // The new leader must grant the permit once the frozen holder's lease duration passes.
        await using _permit = await untilAborted(
          semaphore.acquire({ signal: t.signal }),
          t.signal,
        );
      } finally {
        holder.process.signal('SIGCONT');
      }

      // Assert: the permit's signal follows the loss of its key.
      const lost = await holder.next('lost', { signal: t.signal });
      assert.equal(lost.reason, 'LeaseLostError');
    },
  );

  test(
    'a permit of weight 2 that loses one of its keys aborts its signal with LeaseLostError',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows cannot freeze a process with SIGSTOP'
          : false,
    },
    async (t) => {
      // Arrange: a leader process, and a holder process that holds both permits as one permit.
      await using fixture = await socket.subject.fixture(process.env);
      const name = uniqueKey();
      const participant = (leaseDuration: number, body: string) => `
        import { Mutex } from ${JSON.stringify(mutexUrl.href)};
        import { Semaphore } from ${JSON.stringify(semaphoreUrl.href)};
        import { SocketStore } from ${JSON.stringify(socketStoreUrl.href)};
        const store = new SocketStore(${JSON.stringify(fixture.location)}, { clock: globalThis, leaseDuration: ${leaseDuration} });
        const semaphore = new Semaphore({ mutex: new Mutex(store), name: ${JSON.stringify(name)}, permits: 2 });
        setInterval(() => {}, 1000);
        ${body}
      `;
      const leads = `await semaphore.holders(); process.send({ type: 'leading' });`;
      // The first process to look leads.
      await using first = await new NodeCommand(participant(15_000, leads), {
        name: 'first leader',
        env: process.env,
        clock: globalThis,
      }).start({ ready: { message: 'leading' }, signal: t.signal });
      // The holder's lease duration bounds both recoveries below: the second
      // leader's, which it must miss, and the third leader's, which it must reach.
      await using holder = await new NodeCommand(
        participant(
          3_000,
          `
            const permit = await semaphore.acquire({ signal: undefined, weight: 2 });
            process.send({ type: 'entered' });
            await new Promise((resolve) => permit.signal.addEventListener('abort', resolve, { once: true }));
            process.send({ type: 'lost', reason: permit.signal.reason?.name });
          `,
        ),
        { name: 'holder', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'entered' }, signal: t.signal });

      // Act: the holder freezes past the recovery of a second leader, and this
      // process takes the second permit key there, with a newer token than the
      // holder's. When the second leader dies and the holder thaws, both
      // reassert that key to the third leader, and the newer token keeps it.
      using frozen = new DisposableStack();
      holder.process.signal('SIGSTOP');
      frozen.defer(() => {
        holder.process.signal('SIGCONT');
      });
      first.process.signal('SIGKILL');
      await first.process.ended;
      await using second = await new NodeCommand(participant(15_000, leads), {
        name: 'second leader',
        env: process.env,
        clock: globalThis,
      }).start({ ready: { message: 'leading' }, signal: t.signal });
      await using host = await socket.subject.open(fixture.location);
      const taken = await untilAborted(
        hold(new Mutex(host.store), `${name}/permit/1`),
        t.signal,
      );
      try {
        second.process.signal('SIGKILL');
        await second.process.ended;
        frozen.dispose();
        const lost = await holder.next('lost', { signal: t.signal });

        // Assert: the permit's signal aborts, while the holder keeps its other key.
        assert.equal(lost.reason, 'LeaseLostError');
        assert.equal(
          await new Mutex(host.store).isHeld(`${name}/permit/0`),
          true,
          'The holder must have lost only one of its two keys',
        );
      } finally {
        await taken.release();
      }
    },
  );
});
