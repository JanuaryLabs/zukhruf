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

  test('a task that throws its own error after its key is lost rejects its caller with LeaseLostError', async (t) => {
    // Arrange: a task holds a key through the Mutex.
    await using follower = await followerOfStandIn();
    const { leader, store } = follower;
    const leased = Promise.withResolvers<FencedLease>();
    const finish = new Latch();
    const thrown = new Error('the write failed');
    const running = new Mutex(store).acquire('product:42', async (lease) => {
      leased.resolve(lease);
      await finish.wait();
      throw thrown;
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

      // Act: the key is lost while the task runs, and then the task fails.
      first.drop();
      (await connection(t, leader, 1)).refuse();
      // The key must be lost.
      await untilAborted(aborted(lease.signal, lease), t.signal);
      finish.open();

      // Assert: the caller learns the key was not exclusive, with the task's error kept.
      await assert.rejects(running, (error: unknown) => {
        assert.ok(error instanceof LeaseLostError, String(error));
        assert.equal(error.subject, 'product:42');
        assert.equal(error.cause, thrown);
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
  });
});

describe('A socket store whose caller gives up or disposes it', () => {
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

describe('A socket store that reconnects', () => {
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
});
