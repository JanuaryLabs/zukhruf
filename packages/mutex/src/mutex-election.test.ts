import assert from 'node:assert/strict';
import { setImmediate as afterPendingReactions } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { Backoff, Latch, untilAborted } from '@zukhruf/async';
import { LeaderSelector, type LeaderSelectorListener } from '@zukhruf/election';
import {
  CounterTokenSource,
  EpochTokenSource,
  type TokenSource,
} from '@zukhruf/fencing';
import { TemporaryFiles } from '@zukhruf/fs';
import { LeaseController, LeaseLostError } from '@zukhruf/lease';
import { describe, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';

import { type LockStore, Mutex, MutexElection } from './index.ts';
import { MemoryStore } from './lock-stores/memory/index.ts';
import { SocketStore } from './lock-stores/socket/index.ts';
import { onUnixSockets } from './testing/on-unix-sockets.ts';
import { strictlyIncreases } from './testing/strictly-increases.ts';

// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so the
// process's 'warning' events also hold those of the tests beside it, and a
// replaced process.emitWarning would take theirs. process.emitWarning
// delivers on a nextTick armed in the context of its caller, so a test keeps
// a warning only when getTestContext() is the test itself.

/** Waits 1 s, 2 s, 4 s and so on, with no jitter. */
const backoff = new Backoff({
  initial: 1000,
  multiplier: 2,
  max: 60_000,
  jitter: { kind: 'none' },
});

/** Holds the leadership until `signal` aborts, and then rejects with its reason, as a writer that runs until it is stopped. */
const untilStopped = (signal: AbortSignal) =>
  untilAborted(new Promise<never>(() => {}), signal);

/** Whether `promise` settled within the pending reactions. */
const settledSoon = async (promise: Promise<unknown>) => {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let turn = 0; turn < 5; turn++) await afterPendingReactions();
  return settled;
};

/**
 * A lock store over a MemoryStore. The test can take the last lease away, as
 * a database store loses a lease when its session ends, or the first lease at
 * its grant. It counts the tries and the waits.
 */
function testStore({
  losesFirstGrant = false,
  tokens = new CounterTokenSource(),
}: {
  losesFirstGrant?: boolean;
  tokens?: TokenSource;
} = {}) {
  const inner = new MemoryStore({ tokens });
  const leases: LeaseController[] = [];
  let tries = 0;
  let waits = 0;
  const losable = (
    key: string,
    handle: Awaited<ReturnType<LockStore['acquire']>>,
  ) => {
    const lease = new LeaseController(key);
    if (losesFirstGrant && leases.length === 0) lease.lose();
    leases.push(lease);
    return {
      token: handle.token,
      signal: lease.signal,
      [Symbol.asyncDispose]: async () => {
        lease.end();
        await handle[Symbol.asyncDispose]();
      },
    };
  };
  const store: LockStore = {
    acquire: async (key, options) => {
      waits++;
      return losable(key, await inner.acquire(key, options));
    },
    tryAcquire: async (key) => {
      tries++;
      const handle = await inner.tryAcquire(key);
      return handle && losable(key, handle);
    },
    isHeld: (key) => inner.isHeld(key),
  };
  return {
    mutex: new Mutex(store),
    loseLease: () => leases.at(-1)?.lose(),
    lastLease: () => leases.at(-1)?.signal,
    tries: () => tries,
    waits: () => waits,
  };
}

describe('A lost lease', () => {
  test('a grant whose lease the store already took away is no term: the campaign wins the next grant', async () => {
    // Arrange
    const store = testStore({ losesFirstGrant: true });
    const election = new MutexElection({
      key: store.mutex.key('warehouse-writer'),
      clock: globalThis,
    });

    // Act
    await using term = await election.campaign({ timeout: Infinity });

    // Assert
    assert.ok(term);
    assert.equal(term.epoch, 2n, 'The term is of the second grant');
    assert.equal(term.signal.aborted, false);
  });
});

describe('A campaign against a busy key', () => {
  test('with timeout 0, it tries once and resolves undefined at once, also when the key itself waits, and leaves no waiter behind', async (t) => {
    // Arrange: a key whose own acquire mode waits.
    const store = testStore();
    const holder = new Latch();
    const holding = store.mutex.acquire('warehouse-writer', () =>
      holder.wait(),
    );
    const election = new MutexElection({
      key: store.mutex.key('warehouse-writer'),
      clock: globalThis,
    });

    // Act
    const campaign = election.campaign({ timeout: 0 });

    // Assert
    assert.equal(
      await settledSoon(campaign),
      true,
      'A campaign of timeout 0 must not wait',
    );
    assert.equal(await campaign, undefined);
    assert.deepEqual(
      { tries: store.tries(), waits: store.waits() },
      { tries: 1, waits: 1 },
      'One try, beside the wait of the holder',
    );
    holder.open();
    await holding;
    await waitFor(
      async () =>
        assert.equal(await store.mutex.isHeld('warehouse-writer'), false),
      { signal: t.signal },
    );
  });
});

describe('A campaign that stops while it waits', () => {
  test('when its caller aborts, the campaign ends without a term, and the key goes to the next holder', async (t) => {
    // Arrange
    const lockStore = testStore();
    const holder = new Latch();
    const holding = lockStore.mutex.acquire('warehouse-writer', () =>
      holder.wait(),
    );
    const caller = new AbortController();
    const election = new MutexElection({
      key: lockStore.mutex.key('warehouse-writer'),
      clock: createClock(),
    });
    const campaign = election.campaign({
      timeout: 1000,
      signal: caller.signal,
    });
    await waitFor(() => assert.equal(lockStore.waits(), 2), {
      signal: t.signal,
    });

    // Act
    const reason = new Error('The host stops');
    caller.abort(reason);

    // Assert
    await assert.rejects(campaign, (error) => error === reason);
    holder.open();
    await holding;
    await waitFor(
      async () =>
        assert.equal(await lockStore.mutex.isHeld('warehouse-writer'), false),
      { signal: t.signal },
    );
    await lockStore.mutex.acquire('warehouse-writer', async () => {});
  });
});

describe('The epoch and the clean shutdown', () => {
  test('the epoch of a term is the fencing token of its grant, also above 2^31, so it follows the tokens of the other holders', async () => {
    // Arrange: the tokens of a socket-store leader of epoch 7 are 7 << 32 | sequence.
    const store = testStore({ tokens: new EpochTokenSource(7n) });
    const election = new MutexElection({
      key: store.mutex.key('warehouse-writer'),
      clock: globalThis,
    });
    const epochs: bigint[] = [];

    // Act
    const first = await election.campaign();
    assert.ok(first);
    epochs.push(first.epoch);
    await first.resign();
    const other = await store.mutex.acquire(
      'warehouse-writer',
      async ({ token }) => token.value,
    );
    const second = await election.campaign();
    assert.ok(second);
    epochs.push(second.epoch);
    await second.resign();

    // Assert
    assert.deepEqual(
      [epochs[0], other, epochs[1]],
      [(7n << 32n) | 1n, (7n << 32n) | 2n, (7n << 32n) | 3n],
    );
  });
});

describe('A leader selector over a key', () => {
  test('with autoRequeue, a lost lease aborts the signal of the task with the loss, and the next round leads with a higher epoch', async (t) => {
    // Arrange
    const store = testStore();
    const epochs: bigint[] = [];
    const signals: AbortSignal[] = [];
    await using _selector = LeaderSelector.start(
      new MutexElection({
        key: store.mutex.key('warehouse-writer'),
        clock: globalThis,
      }),
      {
        takeLeadership: async (term, signal) => {
          epochs.push(term.epoch);
          signals.push(signal);
          await untilStopped(signal);
        },
      },
      { autoRequeue: { backoff, clock: createClock() } },
    );
    await waitFor(() => assert.equal(epochs.length, 1), { signal: t.signal });
    const firstLease = store.lastLease();

    // Act
    store.loseLease();

    // Assert
    await waitFor(() => assert.equal(epochs.length, 2), { signal: t.signal });
    const [lost, next] = signals;
    const reason: unknown = lost?.reason;
    assert.ok(reason instanceof LeaseLostError);
    assert.equal(reason.cause, firstLease?.reason);
    assert.ok(strictlyIncreases(epochs));
    assert.equal(next?.aborted, false);
  });
});

describe('Over a socket store', () => {
  test(
    'two selectors of one directory lead one at a time, and the dispose of the leader hands the key to the other, at a higher epoch',
    onUnixSockets,
    async (t) => {
      // Arrange: two app instances on one host.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using firstStore = new SocketStore(directory.path, {
        clock: globalThis,
      });
      await using secondStore = new SocketStore(directory.path, {
        clock: globalThis,
      });
      const leads: Array<{ instance: string; epoch: bigint }> = [];
      const writer = (instance: string): LeaderSelectorListener => ({
        takeLeadership: async (term, signal) => {
          leads.push({ instance, epoch: term.epoch });
          await untilStopped(signal);
        },
      });
      const election = (store: SocketStore) =>
        new MutexElection({
          key: new Mutex(store).key('warehouse-writer'),
          clock: globalThis,
        });
      const autoRequeue = { backoff, clock: globalThis };
      const first = LeaderSelector.start(
        election(firstStore),
        writer('first'),
        { autoRequeue },
      );
      await waitFor(() => assert.equal(leads.length, 1), { signal: t.signal });
      await using second = LeaderSelector.start(
        election(secondStore),
        writer('second'),
        { autoRequeue },
      );
      // The second waits in the line of the key, or wrongly leads.
      await waitFor(
        async () =>
          assert.ok(
            leads.length > 1 ||
              (await new Mutex(secondStore).waiting('warehouse-writer')) === 1,
          ),
        { signal: t.signal },
      );
      assert.equal(
        leads.length,
        1,
        'The second must wait while the first leads',
      );
      assert.equal(second.hasLeadership, false);

      // Act
      await first[Symbol.asyncDispose]();

      // Assert
      await waitFor(() => assert.equal(leads.length, 2), {
        signal: t.signal,
      });
      assert.deepEqual(
        leads.map(({ instance }) => instance),
        ['first', 'second'],
      );
      assert.ok(strictlyIncreases(leads.map(({ epoch }) => epoch)));
      assert.equal(second.hasLeadership, true);
    },
  );
});
