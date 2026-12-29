import assert from 'node:assert/strict';

import { Latch, untilAborted } from '@zukhruf/async';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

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
import * as memory from '../testing/subjects/memory.ts';
import * as socket from '../testing/subjects/socket.ts';
import * as ticketQueueFile from '../testing/subjects/ticket-queue-file.ts';
import { pollInterval } from '../testing/timing.ts';
import { watch } from '../testing/watch.ts';

const socketStoreUrl = new URL('./socket/index.ts', import.meta.url);

/** A lock store open in this thread that gives a busy key in first-come order (ADR 0041). */
type FifoHost = Host<FifoLockStore>;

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
describe('Semaphore with MemoryStore', () => {
  const store = memory.subject;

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
            Promise.all(holders.map((holder) => holder[Symbol.asyncDispose]())),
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
        if ([heavy, light].some(({ now }) => now.status !== 'pending')) return;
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

// IpcStore and SocketStore have one line, in the coordinator, and
// TicketQueueFileStore has its own.
describe('Semaphore order across processes', () => {
  for (const store of [socket, ticketQueueFile])
    firstComeAcrossProcesses<FifoHost>(store.subject, store.sharing);
});

// Of the stores that a semaphore takes, only SocketStore loses a key of a
// holder that still runs, after a failover (ADR 0033). MemoryStore,
// ThreadStore, IpcStore and TicketQueueFileStore keep the key of a holder
// until it gives the key back or stops. This test proves that a permit's
// signal follows the loss of its keys; SocketStore's own tests prove why the
// store loses a key.
describe('Semaphore lease loss with SocketStore', () => {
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
