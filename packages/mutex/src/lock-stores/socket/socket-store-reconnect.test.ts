import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type TestContext, describe } from 'node:test';
import { aborted } from 'node:util';

import { Latch, untilAborted } from '@zukhruf/async';
import type { FencedLease } from '@zukhruf/fencing';
import { TemporaryFiles } from '@zukhruf/fs';
import { Server } from '@zukhruf/net';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';

import { LeaseLostError, type LockHandle, Mutex } from '../../index.ts';
import { isRecord } from '../../shared/is-record.ts';
import { directorySocket } from '../../testing/directory-socket.ts';
import { linesOf } from '../../testing/lines-of.ts';
import { type Settlement, watch } from '../../testing/watch.ts';
import { SocketStore } from './index.ts';
import { socketElection } from './socket-election.ts';

const socketUrl = new URL('./index.ts', import.meta.url);

/** One connection a store opened to the stand-in leader, as the leader sees it. */
interface LeaderSide {
  /** The first line the store sent, parsed. */
  hello: unknown;
  /** Every line after the hello, parsed, in order, but the end-of-reasserts markers. */
  readonly requests: Record<string, unknown>[];
  /** For each end-of-reasserts marker, how many requests came before it. */
  readonly markers: number[];
  /** Opens when the connection closed. */
  readonly closed: Latch;
  welcome(): void;
  refuse(): void;
  answer(response: Record<string, unknown>): void;
  drop(): void;
}

/**
 * A leader that the test plays by hand, on the socket a store connects to. It
 * keeps every connection and every line it reads, and answers only when the
 * test tells it to. The test holds the term, so the store follows it.
 */
async function standInLeader(directory: string) {
  const connections: LeaderSide[] = [];
  const serving = await new Server((socket) => {
    const write = (message: Record<string, unknown>) =>
      socket.write(`${JSON.stringify(message)}\n`);
    const side: LeaderSide = {
      hello: undefined,
      requests: [],
      markers: [],
      closed: new Latch(),
      welcome: () => {
        write({ op: 'welcome' });
      },
      refuse: () => {
        socket.end(`${JSON.stringify({ op: 'refused', version: 99 })}\n`);
      },
      answer: (response) => {
        write(response);
      },
      drop: () => {
        socket.destroy();
      },
    };
    socket.once('close', () => side.closed.open());
    connections.push(side);
    linesOf(socket).on('line', (line) => {
      const message: unknown = JSON.parse(line);
      if (side.hello === undefined) side.hello = message;
      else if (isRecord(message) && message.op === 'reasserted') {
        side.markers.push(side.requests.length);
      } else side.requests.push(isRecord(message) ? message : { line });
    });
  }).serve(directorySocket(directory));
  return { connections, [Symbol.asyncDispose]: () => serving.close() };
}

/**
 * A store that follows a stand-in leader: the test holds the term, so the
 * store never leads, and plays the leader on every connection the store opens.
 */
async function followerOfStandIn() {
  await using stack = new AsyncDisposableStack();
  const directory = stack.use(
    await new TemporaryFiles().directory('mutex-test-'),
  );
  stack.use(await socketElection(directory.path, globalThis).campaign());
  const leader = stack.use(await standInLeader(directory.path));
  const store = stack.use(
    new SocketStore(directory.path, { clock: globalThis }),
  );
  const owned = stack.move();
  return {
    directory: directory.path,
    leader,
    store,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

type StandInLeader = Awaited<ReturnType<typeof standInLeader>>;

/** The `index`th connection the store opened, once its hello arrived. */
async function connection(
  t: TestContext,
  leader: StandInLeader,
  index: number,
) {
  await waitFor(
    () =>
      assert.notEqual(
        leader.connections[index]?.hello,
        undefined,
        `The store must open connection ${index + 1} and say hello`,
      ),
    { signal: t.signal },
  );
  const side = leader.connections[index];
  if (side === undefined)
    throw new Error(`There is no connection ${index + 1}`);
  return side;
}

/** The `index`th request on `side`, once it arrived. */
async function request(t: TestContext, side: LeaderSide, index: number) {
  await waitFor(
    () =>
      assert.ok(
        side.requests.length > index,
        `The leader must read request ${index + 1}; it read ${JSON.stringify(side.requests)}`,
      ),
    { signal: t.signal },
  );
  const sent = side.requests[index];
  if (sent === undefined) throw new Error(`There is no request ${index + 1}`);
  return sent;
}

/**
 * Resolves once every request that `store` sent before is in `side.requests`:
 * the store looks at a key, and the leader reads the lines of a connection in
 * order. The look is answered and taken out of the requests.
 */
async function everythingSent(
  t: TestContext,
  store: SocketStore,
  side: LeaderSide,
) {
  const key = randomUUID();
  watch(store.isHeld(key));
  await waitFor(
    () => {
      const look = side.requests.find((sent) => sent.key === key);
      if (look === undefined) throw new Error('The leader must read the look');
      side.requests.splice(side.requests.indexOf(look), 1);
      side.answer({ op: 'held', id: look.id, held: false });
    },
    { signal: t.signal },
  );
}

/**
 * Another store of the directory reaches the leader and asks a look. It takes
 * the same steps as every store that connects, and starts them now, so a
 * connection that a store began to open before is in `leader.connections`
 * when this resolves. The connection of the other store is taken out of them.
 */
async function anotherStoreConnected(
  t: TestContext,
  { leader, directory }: { leader: StandInLeader; directory: string },
) {
  await using other = new SocketStore(directory, { clock: globalThis });
  const key = randomUUID();
  watch(other.isHeld(key));
  const greeted = new Set(leader.connections);
  await waitFor(
    () => {
      for (const side of leader.connections) {
        if (side.hello === undefined || greeted.has(side)) continue;
        greeted.add(side);
        side.welcome();
      }
      const index = leader.connections.findIndex(({ requests }) =>
        requests.some((sent) => sent.key === key),
      );
      assert.notEqual(index, -1, 'The other store must reach the leader');
      leader.connections.splice(index, 1);
    },
    { signal: t.signal },
  );
}

/**
 * Resolves once the store behind `side` gave back two grants that nobody
 * waits for, or its process ended. The second grant goes out after the answer
 * to the first, when the process has nothing left to do but wait, so a process
 * that its connection does not keep alive ends before it can answer.
 */
async function answeredTwiceOrEnded(
  t: TestContext,
  side: LeaderSide,
  end: { readonly now: Settlement<unknown> },
) {
  for (const id of [randomUUID(), randomUUID()]) {
    side.answer({ op: 'granted', id, token: '1' });
    await waitFor(
      () => {
        if (end.now.status !== 'pending') return;
        const index = side.requests.findIndex((sent) => sent.id === id);
        assert.notEqual(index, -1, 'The store must give the grant back');
        side.requests.splice(index, 1);
      },
      { signal: t.signal },
    );
  }
}

/** Welcomes the first connection, grants the acquire on it, and gives back the lease. */
async function holding(
  t: TestContext,
  leader: StandInLeader,
  acquiring: Promise<LockHandle>,
) {
  const first = await connection(t, leader, 0);
  first.welcome();
  const { id } = await request(t, first, 0);
  first.answer({ op: 'granted', id, token: '1' });
  return acquiring;
}

describe('A socket store that loses its leader', () => {
  test('a holder whose reconnect is refused learns that its lease was lost', async (t) => {
    // Arrange: the store holds a key that its leader granted.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const unhandled: unknown[] = [];
    const collect = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', collect);

    try {
      const lease = await holding(t, leader, store.acquire('product:42'));

      // Act: the connection drops, and the leader behind the next one refuses this store's protocol.
      (await connection(t, leader, 0)).drop();
      (await connection(t, leader, 1)).refuse();
      // The key must be lost.
      await untilAborted(aborted(lease.signal, lease), t.signal);
      // The store connects again for a new call, many turns after the refusal, so an unhandled rejection of it was reported.
      watch(store.isHeld('product:42'));
      await connection(t, leader, 2);

      // Assert: no leader heard the reassert, so another holder may have the
      // key; releasing it then has nothing left to release.
      assert.ok(
        lease.signal.reason instanceof LeaseLostError,
        `The lease must say the key is lost, not ${String(lease.signal.reason)}`,
      );
      assert.equal(lease.signal.reason.subject, 'product:42');
      await lease[Symbol.asyncDispose]();
      assert.deepEqual(
        unhandled,
        [],
        'A refused reconnect must not become an unhandled rejection',
      );
    } finally {
      process.off('unhandledRejection', collect);
    }
  });

  test('a task whose key is lost while it runs is told before it ends, and its caller then gets LeaseLostError', async (t) => {
    // Arrange: a task holds a key through the Mutex.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const timeline: string[] = [];
    const leased = Promise.withResolvers<FencedLease>();
    const finish = new Latch();
    const running = new Mutex(store)
      .acquire('product:42', async (lease) => {
        lease.signal.addEventListener('abort', () => {
          timeline.push(
            lease.signal.reason instanceof LeaseLostError
              ? `the task is told ${lease.signal.reason.subject} is lost`
              : `unexpected reason: ${String(lease.signal.reason)}`,
          );
        });
        leased.resolve(lease);
        await finish.wait();
        timeline.push('the task ends');
      })
      .catch((error: unknown) => {
        timeline.push(
          error instanceof LeaseLostError
            ? 'LeaseLostError after the task'
            : `unexpected: ${String(error)}`,
        );
      });

    try {
      const first = await connection(t, leader, 0);
      first.welcome();
      first.answer({
        op: 'granted',
        id: (await request(t, first, 0)).id,
        token: '1',
      });
      const lease = await leased.promise;

      // Act: while the task runs, the connection drops and the next leader refuses this store.
      first.drop();
      (await connection(t, leader, 1)).refuse();
      // The key must be lost.
      await untilAborted(aborted(lease.signal, lease), t.signal);
      finish.open();
      await running;

      // Assert: the task heard of the loss while it could still stop writing,
      // and finishing normally does not hide that the key was not exclusive.
      assert.deepEqual(timeline, [
        'the task is told product:42 is lost',
        'the task ends',
        'LeaseLostError after the task',
      ]);
    } finally {
      finish.open();
    }
  });

  void test.each(
    [
      [
        'its own error',
        (_lease: FencedLease) => new Error('the write failed'),
        // A new LeaseLostError for the key, keeping the task's error as its cause.
        (error: LeaseLostError, thrown: unknown) =>
          error.subject === 'product:42' && error.cause === thrown,
      ],
      [
        'the reason of its lease signal',
        (lease: FencedLease): unknown => lease.signal.reason,
        // The lease's own LeaseLostError, not wrapped again.
        (error: LeaseLostError, thrown: unknown) =>
          error === thrown && error.cause === undefined,
      ],
    ] as const,
    ([what, failure, expected]) =>
      test(`a task that throws ${what} after its key is lost rejects its caller with LeaseLostError`, async (t) => {
        // Arrange: a task holds a key through the Mutex.
        await using follower = await followerOfStandIn();
        const { leader, store } = follower;
        const leased = Promise.withResolvers<FencedLease>();
        const finish = new Latch();
        let thrown: unknown;
        const running = new Mutex(store).acquire(
          'product:42',
          async (lease) => {
            leased.resolve(lease);
            await finish.wait();
            thrown = failure(lease);
            throw thrown;
          },
        );

        try {
          const first = await connection(t, leader, 0);
          first.welcome();
          first.answer({
            op: 'granted',
            id: (await request(t, first, 0)).id,
            token: '1',
          });
          const lease = await leased.promise;

          // Act: the key is lost while the task runs, and then the task fails.
          first.drop();
          (await connection(t, leader, 1)).refuse();
          // The key must be lost.
          await untilAborted(aborted(lease.signal, lease), t.signal);
          finish.open();

          // Assert: the caller learns the key was not exclusive, with the task's error kept.
          await assert.rejects(running, (error: unknown) => {
            assert.ok(error instanceof LeaseLostError, String(error));
            assert.ok(
              expected(error, thrown),
              `Unexpected LeaseLostError: cause ${String(error.cause)}`,
            );
            return true;
          });
        } finally {
          finish.open();
          // The call must end.
          await untilAborted(
            running.catch(() => {}),
            t.signal,
          );
        }
      }),
  );

  test('a task whose reassert the new leader rejects is told before it ends, and releases nothing', async (t) => {
    // Arrange: a task holds a key through the Mutex.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const told = Promise.withResolvers<unknown>();
    const leased = new Latch();
    const finish = new Latch();
    const run = new Mutex(store).acquire('product:42', async (lease) => {
      lease.signal.addEventListener('abort', () =>
        told.resolve(lease.signal.reason),
      );
      leased.open();
      await finish.wait();
    });
    const running = watch(run);

    try {
      const first = await connection(t, leader, 0);
      first.welcome();
      first.answer({
        op: 'granted',
        id: (await request(t, first, 0)).id,
        token: '1',
      });
      await leased.wait();

      // Act: the connection drops, and the leader behind the next one rejects the reassert.
      first.drop();
      const second = await connection(t, leader, 1);
      second.welcome();
      const reassert = await request(t, second, 0);
      second.answer({ op: 'rejected', id: reassert.id });
      const reason = await told.promise;
      finish.open();
      // The call must end.
      await untilAborted(
        run.catch(() => {}),
        t.signal,
      );
      await everythingSent(t, store, second);

      // Assert: the task was told while it ran, the call reports the loss, and
      // the leader that refused the key is not asked to release it.
      assert.equal(reassert.op, 'reassert');
      assert.ok(reason instanceof LeaseLostError, String(reason));
      assert.equal(reason.subject, 'product:42');
      const ended = running.now;
      assert.deepEqual(
        [ended.status, ended.status === 'rejected' && ended.reason === reason],
        ['rejected', true],
        `The call must reject with the lease's LeaseLostError, not ${JSON.stringify(ended)}`,
      );
      assert.deepEqual(
        second.requests.filter((sent) => sent.op === 'release'),
        [],
        'A lost lease must not be released',
      );
    } finally {
      finish.open();
    }
  });
});

describe('A socket store whose caller gives up or disposes it', () => {
  test('an acquire given up before the connection opens never reaches the leader', async (t) => {
    // Arrange: an acquire waits for the leader to welcome the store.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const giveUp = new AbortController();
    const acquiring = store.acquire('product:42', { signal: giveUp.signal });
    const first = await connection(t, leader, 0);

    // Act: the caller gives up, then the leader welcomes the store.
    giveUp.abort();
    await assert.rejects(acquiring, { name: 'AbortError' });
    first.welcome();
    await everythingSent(t, store, first);

    // Assert
    assert.deepEqual(
      first.requests,
      [],
      'A request given up before it was sent must never be sent',
    );
  });

  test('a grant that arrives after the caller gave up is cancelled and then released', async (t) => {
    // Arrange: an acquire reached the leader.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const giveUp = new AbortController();
    const acquiring = store.acquire('product:42', { signal: giveUp.signal });
    const first = await connection(t, leader, 0);
    first.welcome();
    const acquire = await request(t, first, 0);

    // Act: the caller gives up, and the leader's grant crosses the cancel.
    giveUp.abort();
    await assert.rejects(acquiring, { name: 'AbortError' });
    const cancel = await request(t, first, 1);
    first.answer({ op: 'granted', id: acquire.id, token: '1' });
    const release = await request(t, first, 2);

    // Assert: the leader is told to cancel, and the key it granted anyway is given back.
    assert.equal(acquire.op, 'acquire');
    assert.deepEqual(cancel, { op: 'cancel', id: acquire.id });
    assert.deepEqual(release, { op: 'release', id: acquire.id });
  });

  test('a store disposed as its connection opens rejects its acquire, sends nothing, and closes that connection', async (t) => {
    // Arrange: an acquire waits for the first connection, and the store is disposed the moment it follows a leader.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const acquiring = watch(store.acquire('product:42'));
    store.once('role', () => void store[Symbol.asyncDispose]());
    const first = await connection(t, leader, 0);

    // Act: the leader welcomes the store.
    first.welcome();
    // The store must close the connection.
    await untilAborted(first.closed.wait(), t.signal);
    await anotherStoreConnected(t, follower);

    // Assert
    const ended = acquiring.now;
    const failure = ended.status === 'rejected' ? ended.reason : undefined;
    const otherEnd = `A disposed store must reject its acquire as closed, not ${JSON.stringify(ended)}`;
    assert.ok(Error.isError(failure), otherEnd);
    assert.match(failure.message, /closed/, otherEnd);
    assert.deepEqual(
      first.requests,
      [],
      'Nothing may be sent on a connection that opens as the store is disposed',
    );
    assert.equal(
      leader.connections.length,
      1,
      'A disposed store must not connect again',
    );
  });

  test('disposing a store rejects its waiting acquire, closes its connection, and does not connect again', async (t) => {
    // Arrange: an acquire reached a leader that does not answer it.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const acquire = store.acquire('product:42');
    const acquiring = watch(acquire);
    const first = await connection(t, leader, 0);
    first.welcome();
    await request(t, first, 0);

    // Act
    await store[Symbol.asyncDispose]();

    // Assert: the waiter is rejected, the leader sees the connection close, and nothing comes back.
    await untilAborted(
      acquire.catch(() => {}),
      t.signal,
    );
    assert.equal(
      acquiring.now.status,
      'rejected',
      'A waiting acquire must be rejected when its store is disposed',
    );
    // The store must close its connection.
    await untilAborted(first.closed.wait(), t.signal);
    await assert.rejects(
      untilAborted(store.acquire('product:42'), t.signal),
      /closed/,
      'A disposed store must refuse new calls',
    );
    await anotherStoreConnected(t, follower);
    assert.equal(
      leader.connections.length,
      1,
      'A disposed store must not connect again',
    );
  });
});

/** Opens the store's first connection with a try that the leader answers busy, and gives back that connection. */
async function warmedUp(
  t: TestContext,
  leader: StandInLeader,
  store: SocketStore,
) {
  const warmUp = store.tryAcquire('warm-up');
  const first = await connection(t, leader, 0);
  first.welcome();
  first.answer({ op: 'busy', id: (await request(t, first, 0)).id });
  assert.equal(await warmUp, undefined);
  return first;
}

describe('A socket store that reconnects', () => {
  test('a try made while the store reconnects is asked of the new leader once', async (t) => {
    // Arrange: the first connection dropped, and the next one waits for its welcome.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    (await warmedUp(t, leader, store)).drop();
    const second = await connection(t, leader, 1);

    // Act
    const trying = store.tryAcquire('product:42');
    second.welcome();
    const sent = await request(t, second, 0);
    second.answer({ op: 'granted', id: sent.id, token: '1' });
    const lease = await trying;
    await everythingSent(t, store, second);

    // Assert: no leader said busy, so the new one decides, and it is asked once.
    assert.ok(
      lease,
      'A free key must be granted to a try made during a reconnect',
    );
    assert.deepEqual(
      second.requests.map((request) => request.op),
      ['try'],
      'The try must be sent once, and its grant kept',
    );
  });

  test('an acquire made while the store reconnects is sent once on the new connection', async (t) => {
    // Arrange: the first connection dropped, and the next one waits for its welcome.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    (await warmedUp(t, leader, store)).drop();
    const second = await connection(t, leader, 1);

    // Act
    watch(store.acquire('product:42'));
    second.welcome();
    await request(t, second, 0);
    await everythingSent(t, store, second);

    // Assert
    assert.deepEqual(
      second.requests.map((request) => request.op),
      ['acquire'],
      'The acquire must be sent exactly once',
    );
  });

  test('an acquire whose connection drops before it is answered is sent again once, and granted on the next connection', async (t) => {
    // Arrange: an acquire reached the first leader, which does not answer it.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const acquiring = store.acquire('product:42');
    const first = await connection(t, leader, 0);
    first.welcome();
    const acquire = await request(t, first, 0);

    // Act: the connection drops, and the next leader grants the acquire it is sent.
    first.drop();
    const second = await connection(t, leader, 1);
    second.welcome();
    const resent = await request(t, second, 0);
    second.answer({ op: 'granted', id: resent.id, token: '1' });
    const lease = await acquiring;
    await everythingSent(t, store, second);

    // Assert
    assert.equal(lease.token.value, 1n);
    assert.deepEqual(resent, acquire, 'The same acquire must be sent again');
    assert.equal(
      second.requests.length,
      1,
      'The acquire must be sent again exactly once',
    );
  });

  test('a try in flight when its connection drops is answered busy, and not asked again', async (t) => {
    // Arrange: a try reached the first leader, which does not answer it.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const trying = store.tryAcquire('product:42');
    const first = await connection(t, leader, 0);
    first.welcome();
    await request(t, first, 0);

    // Act: the connection drops, and the store follows the next leader.
    first.drop();
    const second = await connection(t, leader, 1);
    second.welcome();

    // Assert: a try is one attempt, and the leader that would have answered it is gone.
    assert.equal(
      await trying,
      undefined,
      'A try in flight when its connection drops must be answered busy',
    );
    await everythingSent(t, store, second);
    assert.deepEqual(second.requests, [], 'A try must not be asked again');
  });

  test('after a reconnect, held keys are reasserted, then the end-of-reasserts marker, before waiting acquires are sent again', async (t) => {
    // Arrange: the store holds one key and waits for another.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const acquiringHeld = store.acquire('held');
    const first = await connection(t, leader, 0);
    first.welcome();
    first.answer({
      op: 'granted',
      id: (await request(t, first, 0)).id,
      token: '7',
    });
    const lease = await acquiringHeld;
    watch(store.acquire('waiting'));
    await request(t, first, 1);

    // Act
    first.drop();
    const second = await connection(t, leader, 1);
    second.welcome();
    await request(t, second, 1);
    await everythingSent(t, store, second);

    // Assert
    assert.deepEqual(
      second.requests.map(({ op, key }) => [op, key]),
      [
        ['reassert', 'held'],
        ['acquire', 'waiting'],
      ],
    );
    assert.deepEqual(
      second.markers,
      [1],
      'The marker must come once, after the reassert and before the acquire',
    );
    assert.equal(lease.token.value, 7n);
    assert.equal(
      second.requests[0]?.token,
      '7',
      'The reassert must carry the token the key was granted with',
    );
  });

  test('a lease released while the store reconnects is not reasserted on the next connection', async (t) => {
    // Arrange: the store holds a key, its connection dropped, and the next one waits for its welcome.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const lease = await holding(t, leader, store.acquire('product:42'));
    (await connection(t, leader, 0)).drop();
    const second = await connection(t, leader, 1);

    // Act: the lease is released with no open connection to tell, then the store follows the next leader.
    await lease[Symbol.asyncDispose]();
    second.welcome();
    // The store sends its reasserts before its marker, so once the marker came, a reassert would have come too.
    await waitFor(() => assert.equal(second.markers.length, 1), {
      signal: t.signal,
    });

    // Assert
    assert.deepEqual(
      second.requests,
      [],
      'A lease being released must never be reasserted after a reconnect',
    );
    assert.deepEqual(
      second.markers,
      [0],
      'A store that holds no key must send only the end-of-reasserts marker',
    );
  });

  test('a look cut off by a lost connection is asked again of the next leader', async (t) => {
    // Arrange: a look reached the first leader, which does not answer it.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const looking = store.isHeld('product:42');
    const first = await connection(t, leader, 0);
    first.welcome();
    await request(t, first, 0);

    // Act: the connection drops, and the next leader answers the look.
    first.drop();
    const second = await connection(t, leader, 1);
    second.welcome();
    const asked = await request(t, second, 0);
    second.answer({ op: 'held', id: asked.id, held: true });

    // Assert
    assert.equal(asked.op, 'isHeld');
    assert.equal(asked.key, 'product:42');
    assert.equal(await looking, true);
  });

  test('a store opens no connection until it is used, and opens one for two first calls', async (t) => {
    // Arrange: the store is only built.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    await anotherStoreConnected(t, follower);
    assert.equal(
      leader.connections.length,
      0,
      'A store that is only built must not connect',
    );

    // Act: two calls arrive before any connection exists.
    watch(store.acquire('first'));
    watch(store.acquire('second'));
    const first = await connection(t, leader, 0);
    first.welcome();
    await request(t, first, 1);
    await everythingSent(t, store, first);
    await anotherStoreConnected(t, follower);

    // Assert
    assert.equal(
      leader.connections.length,
      1,
      'Two first calls must share one connection',
    );
    assert.deepEqual(
      first.requests.map(({ key }) => key),
      ['first', 'second'],
    );
  });
});

describe('A follower process through a reconnect', () => {
  test('a follower process that waits stays alive through a reconnect, and exits by itself once its key is released', async (t) => {
    // Arrange: a process waits for a key from its first call, before any connection exists.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    await using _term = await socketElection(
      directory.path,
      globalThis,
    ).campaign();
    await using leader = await standInLeader(directory.path);
    await using waiter = await new NodeCommand(
      `
					import { SocketStore } from ${JSON.stringify(socketUrl.href)};
					const store = new SocketStore(${JSON.stringify(directory.path)}, { clock: globalThis });
					const lease = await store.acquire('product:42');
					process.send({ type: 'granted' });
					await lease[Symbol.asyncDispose]();
				`,
      { name: 'waiter', env: process.env, clock: globalThis },
    ).start({ signal: t.signal });
    const waiterEnd = watch(waiter.process.ended);
    const first = await connection(t, leader, 0);
    first.welcome();
    await request(t, first, 0);
    await answeredTwiceOrEnded(t, first, waiterEnd);
    assert.equal(
      waiterEnd.now.status,
      'pending',
      `A follower that waits must keep its process alive.\n${waiter.process.stderrTail()}`,
    );

    // Act: the connection drops, and the next leader reads the acquire again.
    first.drop();
    const second = await connection(t, leader, 1);
    second.welcome();
    const resent = await request(t, second, 0);
    await answeredTwiceOrEnded(t, second, waiterEnd);

    // Assert: still alive while it waits, then ends by itself once granted and released.
    assert.equal(
      waiterEnd.now.status,
      'pending',
      `A follower that waits must keep its process alive through a reconnect.\n${waiter.process.stderrTail()}`,
    );
    second.answer({ op: 'granted', id: resent.id, token: '1' });
    // A follower with nothing left to wait for must exit.
    const end = await untilAborted(waiter.process.ended, t.signal);
    assert.deepEqual(end, { exitCode: 0 }, waiter.process.stderrTail());
    assert.ok(waiter.messages.some((message) => message.type === 'granted'));
    assert.deepEqual(
      second.requests.map(({ op }) => op),
      ['acquire', 'release'],
    );
  });

  test('a follower process whose look was answered lets its process exit', async (t) => {
    // Arrange: a process looks at a key, and stays alive only until the test says so.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    await using _term = await socketElection(
      directory.path,
      globalThis,
    ).campaign();
    await using leader = await standInLeader(directory.path);
    await using looker = await new NodeCommand(
      `
					import { SocketStore } from ${JSON.stringify(socketUrl.href)};
					process.once('message', () => {});
					const store = new SocketStore(${JSON.stringify(directory.path)}, { clock: globalThis });
					const held = await store.isHeld('product:42');
					process.send({ type: 'answered', held });
				`,
      { name: 'looker', env: process.env, clock: globalThis },
    ).start({ signal: t.signal });
    const first = await connection(t, leader, 0);
    first.welcome();
    const asked = await request(t, first, 0);

    // Act: the leader answers the look, and the process has nothing else to do.
    first.answer({ op: 'held', id: asked.id, held: false });
    await looker.next('answered', { signal: t.signal });
    looker.send({ type: 'done' });

    // Assert: an answered look does not keep the process alive.
    assert.equal(asked.op, 'isHeld');
    const end = await untilAborted(looker.process.ended, t.signal);
    assert.deepEqual(end, { exitCode: 0 }, looker.process.stderrTail());
  });

  test('a follower process that only holds keys lets its process exit after a reconnect', async (t) => {
    // Arrange: a process holds a key, and stays alive only until the test says so.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    await using _term = await socketElection(
      directory.path,
      globalThis,
    ).campaign();
    await using leader = await standInLeader(directory.path);
    await using holder = await new NodeCommand(
      `
					import { SocketStore } from ${JSON.stringify(socketUrl.href)};
					process.once('message', () => {});
					const store = new SocketStore(${JSON.stringify(directory.path)}, { clock: globalThis });
					await store.acquire('product:42');
					process.send({ type: 'holding' });
				`,
      { name: 'holder', env: process.env, clock: globalThis },
    ).start({ signal: t.signal });
    const first = await connection(t, leader, 0);
    first.welcome();
    first.answer({
      op: 'granted',
      id: (await request(t, first, 0)).id,
      token: '1',
    });
    // The follower must hold the key.
    await holder.next('holding', { signal: t.signal });

    // Act: the connection drops, the next leader reads the reassert, and the process has nothing else to do.
    first.drop();
    const second = await connection(t, leader, 1);
    second.welcome();
    const reassert = await request(t, second, 0);
    holder.send({ type: 'done' });

    // Assert: holding a key alone does not keep the process alive.
    assert.equal(reassert.op, 'reassert');
    // A follower that only holds keys must let its process exit.
    const end = await untilAborted(holder.process.ended, t.signal);
    assert.deepEqual(end, { exitCode: 0 }, holder.process.stderrTail());
  });
});
