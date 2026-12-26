import assert from 'node:assert/strict';

import { createClock } from '@sinonjs/fake-timers';

import type { Clock } from '@zukhruf/async';
import { untilAborted } from '@zukhruf/async';
import { report } from '@zukhruf/errors';
import {
  CounterTokenSource,
  EpochExhaustedError,
  EpochTokenSource,
  type TokenSource,
} from '@zukhruf/fencing';
import { describe, test } from '@zukhruf/parameterized-test';
import { ConnectionSupervisor } from '@zukhruf/rpc';
import { waitFor } from '@zukhruf/testing/async';
import { TestClock } from '@zukhruf/testing/clock';

import {
  scriptedConnector,
  scriptedPeer,
} from '../../testing/scripted-peer.ts';
import { tokensThatFailOnce } from '../../testing/tokens-that-fail-once.ts';
import { watch } from '../../testing/watch.ts';
import { GrantFailedError } from './grant-failed-error.ts';
import { LockCoordinator } from './lock-coordinator.ts';
import type { ClientConnector, LockRequest, LockResponse } from './protocol.ts';
import { RemoteLockClient } from './remote-lock-client.ts';

function clientOver(connector: ClientConnector) {
  return new RemoteLockClient(new ConnectionSupervisor(connector));
}

/** A coordinator's end that grants every acquire and try at once. */
function grantingPeer() {
  let tokens = 0;
  const peer = scriptedPeer<LockRequest, LockResponse>(async (request) => {
    if (request.op === 'acquire' || request.op === 'try') {
      queueMicrotask(() => {
        peer.deliver({ op: 'granted', id: request.id, token: `${++tokens}` });
      });
    }
  });
  return peer;
}

/**
 * A coordinator that started after a failover. It recovers `sessions`, each
 * session id with its lease duration in milliseconds, as a lock server does
 * with the sessions that it found recorded, and `connect` serves a scripted
 * peer of one session.
 */
function coordinatorAfterFailover(
  sessions: Record<string, number>,
  clock: Clock,
  tokens: TokenSource = new CounterTokenSource(),
) {
  const coordinator = new LockCoordinator({
    tokens,
    recovery: { sessions: new Map(Object.entries(sessions)), clock },
  });
  const connect = (session: string) => {
    const peer = scriptedPeer<LockResponse, LockRequest>();
    coordinator.serve(peer.connection, session);
    return peer;
  };
  return { coordinator, connect };
}

/** Whether `peer` was answered `granted` for request `id`. */
const grantedTo = (
  peer: ReturnType<typeof scriptedPeer<LockResponse, LockRequest>>,
  id: string,
) =>
  peer.sent.some((response) => response.op === 'granted' && response.id === id);

describe('A coordinator that recovers the sessions of the term before', () => {
  test('a holder that reasserts long after the failover, within the lease duration of its session, keeps its key, and a waiter is granted only after the release', async (t) => {
    // Arrange: two recorded sessions with the default lease duration.
    const clock = createClock();
    const { coordinator, connect } = coordinatorAfterFailover(
      { holder: 15_000, waiter: 15_000 },
      clock,
    );
    const waiter = connect('waiter');
    waiter.deliver({ op: 'reasserted' });
    waiter.deliver({ op: 'acquire', id: 'w', key: 'product:42' });

    // Act: the holder reconnects 5 seconds after the failover.
    await clock.tickAsync(5000);
    const holder = connect('holder');
    holder.deliver({ op: 'reassert', id: 'h', key: 'product:42', token: '5' });
    holder.deliver({ op: 'reasserted' });
    // The coordinator works in memory only, so after the tick every answer has
    // been sent; the recovery has ended, and the waiter stands in the line.
    await clock.tickAsync(0);
    assert.equal(await coordinator.waiting('product:42'), 1);
    const beforeRelease = [...waiter.sent];
    holder.deliver({ op: 'release', id: 'h' });

    // Assert
    assert.deepEqual(
      holder.sent,
      [],
      'A holder that reasserts within its lease duration must keep its key',
    );
    assert.deepEqual(
      beforeRelease,
      [],
      'No waiter may get the key while its holder still has it',
    );
    await waitFor(
      () =>
        assert.ok(
          grantedTo(waiter, 'w'),
          'The waiter must get the key after the release',
        ),
      { signal: t.signal },
    );
  });

  test('a new leader grants nothing until each recorded session sent its marker', async () => {
    // Arrange
    const clock = createClock();
    const { coordinator, connect } = coordinatorAfterFailover(
      { first: 15_000, second: 15_000 },
      clock,
    );
    const first = connect('first');
    first.deliver({ op: 'reassert', id: 'f', key: 'report:daily', token: '5' });
    first.deliver({ op: 'reasserted' });

    // Act: a key that nobody holds is asked for while the second session has not sent its marker.
    const other = coordinator.acquire('product:42');
    const asked = watch(other);
    // The coordinator works in memory only, so one tick is enough for a grant,
    // as the tick after the last marker shows.
    await clock.tickAsync(0);
    const beforeSecond = asked.now.status;
    // The second session holds no key, so it sends only the marker.
    connect('second').deliver({ op: 'reasserted' });
    await clock.tickAsync(0);
    const afterSecond = asked.now.status;

    // Assert
    assert.equal(
      beforeSecond,
      'pending',
      'Nothing may be granted while a recorded session may still reassert',
    );
    assert.equal(
      afterSecond,
      'fulfilled',
      'The last marker must end the recovery',
    );
    assert.deepEqual(first.sent, [], 'The reasserted key must stay held');
  });

  test('a session that misses its lease duration is fenced', async (t) => {
    // Arrange: a session that stays silent, as a frozen process does, and a slow session with a longer lease.
    const clock = createClock();
    const { coordinator, connect } = coordinatorAfterFailover(
      { frozen: 500, slow: 15_000 },
      clock,
      new EpochTokenSource(2n),
    );
    const staleToken = String((1n << 32n) | 7n);
    const waiter = coordinator.acquire('product:42');

    // Act: the lease duration of the frozen session ends while the slow session still recovers.
    const asked = watch(waiter);
    await clock.tickAsync(499);
    const beforeDeadline = [...coordinator.recovering];
    await clock.tickAsync(1);
    const afterDeadline = [...coordinator.recovering];
    const whileSlowRecovers = asked.now.status;
    const late = connect('frozen');
    // Its marker never comes: only the deadline can end its recovery.
    late.deliver({
      op: 'reassert',
      id: 'h',
      key: 'product:42',
      token: staleToken,
    });
    await waitFor(
      () =>
        assert.ok(late.sent.length > 0, 'The late reassert must be answered'),
      { signal: t.signal },
    );
    connect('slow').deliver({ op: 'reasserted' });
    const lease = await untilAborted(waiter, t.signal);

    // Assert
    assert.deepEqual(
      beforeDeadline,
      ['frozen', 'slow'],
      'The recovery must wait for the session until its lease duration ends',
    );
    assert.deepEqual(
      afterDeadline,
      ['slow'],
      'The recovery must not wait for the session after its lease duration',
    );
    assert.equal(
      whileSlowRecovers,
      'pending',
      'Nothing may be granted while the slow session still recovers',
    );
    assert.deepEqual(
      late.sent,
      [{ op: 'rejected', id: 'h' }],
      'A reassert after the lease duration of its session must be rejected, also while the recovery goes on',
    );
    assert.ok(
      lease.token.value > BigInt(staleToken),
      `The waiter's token ${lease.token.value} must be higher than the fenced holder's ${staleToken}`,
    );
  });

  test('a reassert of a session that the listing did not find is rejected', async (t) => {
    // Arrange
    const clock = createClock();
    const { coordinator, connect } = coordinatorAfterFailover(
      { recorded: 15_000 },
      clock,
    );
    const stranger = connect('unrecorded');

    // Act
    stranger.deliver({
      op: 'reassert',
      id: 's',
      key: 'product:42',
      token: '9',
    });
    stranger.deliver({ op: 'reasserted' });
    connect('recorded').deliver({ op: 'reasserted' });

    // Assert: the key is free once the recorded session ended its recovery.
    await waitFor(
      () =>
        assert.deepEqual(
          stranger.sent,
          [{ op: 'rejected', id: 's' }],
          'A session that was not recorded holds no key of an earlier term',
        ),
      { signal: t.signal },
    );
    // A rejected claim must not keep the key
    await untilAborted(coordinator.acquire('product:42'), t.signal);
  });

  test('a child of an IPC coordinator that sends the marker keeps its keys and gets its answers as before', async (t) => {
    // Arrange: a coordinator with no recovery, as an IPC coordinator or a worker coordinator makes, and a child that holds a key.
    await using clock = new TestClock(t, 0);
    const coordinator = new LockCoordinator({
      tokens: new CounterTokenSource(),
    });
    const child = scriptedPeer<LockResponse, LockRequest>();
    coordinator.serve(child.connection);
    child.deliver({ op: 'reasserted' });
    child.deliver({ op: 'acquire', id: 'a', key: 'product:42' });
    await waitFor(
      () => assert.ok(grantedTo(child, 'a'), 'The child must get the key'),
      { signal: t.signal },
    );

    // Act: the child sends the marker again, as its client does after each connect, then looks.
    child.deliver({ op: 'reasserted' });
    child.deliver({ op: 'isHeld', id: 'look', key: 'product:42' });
    const waiter = coordinator.acquire('product:42');
    await waitFor(
      () =>
        assert.ok(
          child.sent.some((response) => response.id === 'look'),
          'The child must get the answer to its look',
        ),
      { signal: t.signal },
    );

    // Assert: nothing answers the marker, and the child keeps its key.
    assert.deepEqual(child.sent, [
      { op: 'granted', id: 'a', token: '1' },
      { op: 'held', id: 'look', held: true },
    ]);
    const asked = watch(waiter);
    // The coordinator works in memory only, so one tick is enough for a grant,
    // as the tick after the release shows.
    await clock.tick(0);
    assert.equal(await coordinator.waiting('product:42'), 1);
    assert.equal(
      asked.now.status,
      'pending',
      'The child must keep its key after the marker',
    );
    assert.equal(child.closes, 0, 'The marker must not close the connection');
    child.deliver({ op: 'release', id: 'a' });
    await clock.tick(0);
    assert.equal(
      asked.now.status,
      'fulfilled',
      'The key must pass on once the child releases it',
    );
  });
});

describe('Claims that a coordinator registers in the same turn as another event', () => {
  // Kept as a double: two real connections cannot deliver in one turn; socket-store-coordinator.test.ts covers two claims in one write.
  test('a claim outranked while it is being registered gives the key to the newer claim', async () => {
    // Arrange
    const clock = createClock();
    const { coordinator, connect } = coordinatorAfterFailover(
      { older: 15_000, newer: 15_000 },
      clock,
    );
    const older = connect('older');
    const newer = connect('newer');

    // Act: both holders reassert in one turn, so the older claim is outranked before it is registered.
    older.deliver({ op: 'reassert', id: 'o', key: 'product:42', token: '5' });
    newer.deliver({ op: 'reassert', id: 'n', key: 'product:42', token: '9' });
    older.deliver({ op: 'reasserted' });
    newer.deliver({ op: 'reasserted' });
    const waiter = coordinator.acquire('product:42');

    // Assert: the older holder stays connected, yet the key passes to the newer holder and then to the waiter.
    const asked = watch(waiter);
    // The coordinator works in memory only, so one tick is enough for a grant,
    // as the tick after the release shows.
    await clock.tickAsync(0);
    assert.equal(await coordinator.waiting('product:42'), 1);
    assert.equal(
      asked.now.status,
      'pending',
      'The newer holder must have the key after the recovery',
    );
    newer.deliver({ op: 'release', id: 'n' });
    await clock.tickAsync(0);
    assert.equal(
      asked.now.status,
      'fulfilled',
      'An outranked claim must not keep the key after the newer holder releases it',
    );
    assert.deepEqual(older.sent, [{ op: 'rejected', id: 'o' }]);
  });

  // Kept as a double: over a real socket the close arrives after the claim resolves, so only a double makes a claim resolve after its peer left.
  test('a peer that disconnects right after it reasserts does not keep the key', async (t) => {
    // Arrange
    const clock = createClock();
    const { coordinator, connect } = coordinatorAfterFailover(
      { holder: 15_000 },
      clock,
    );
    const holder = connect('holder');

    // Act: the peer reasserts, sends its marker, and disconnects in the same turn.
    holder.deliver({ op: 'reassert', id: 'h', key: 'product:42', token: '5' });
    holder.deliver({ op: 'reasserted' });
    holder.drop();

    // Assert: once the recovery ends, the key is free.
    // A peer that left must not keep the key it reasserted
    await untilAborted(coordinator.acquire('product:42'), t.signal);
  });
});

describe('Remote lock client connection lifecycle', () => {
  // Kept as a double: a real connection reports its drop later, never inside send(); socket-store-reconnect.test.ts covers a drop after the send.
  test('an acquire whose connection drops while it is sent is sent again once on the next connection', async (t) => {
    // Arrange: the first connection drops during the send of the acquire.
    const { connector, calls } = scriptedConnector<LockRequest>();
    const client = clientOver(connector);
    const first = scriptedPeer<LockRequest, LockResponse>(async () => {
      first.drop();
    });
    const second = grantingPeer();
    const acquiring = client.acquire('product:42');
    await waitFor(
      () => assert.equal(calls.length, 1, 'The client must connect'),
      { signal: t.signal },
    );

    try {
      // Act
      calls[0]?.resolve(first.connection);
      await waitFor(
        () => assert.equal(calls.length, 2, 'The client must reconnect'),
        { signal: t.signal },
      );
      calls[1]?.resolve(second.connection);
      const lease = await acquiring;

      // Assert
      assert.ok(
        lease.token.value > 0n,
        'The acquire must be granted on the next connection',
      );
      assert.deepEqual(
        second.sent.map((request) => request.op),
        ['reasserted', 'acquire'],
        'The acquire must be sent again exactly once, after the end-of-reasserts marker',
      );
    } finally {
      await client.close();
    }
  });
});

describe('A request whose token cannot be minted', () => {
  // Kept as a double: only a scripted peer shows that the coordinator never closes the connection.
  test('an acquire is answered failed, the connection stays, and the same request is granted when it is sent again', async (t) => {
    // Arrange
    const coordinator = new LockCoordinator({
      tokens: tokensThatFailOnce(
        new Error('The token file could not be written.'),
      ),
    });
    const peer = scriptedPeer<LockResponse, LockRequest>();
    coordinator.serve(peer.connection);

    // Act
    peer.deliver({ op: 'acquire', id: 'a', key: 'product:42' });
    await waitFor(
      () =>
        assert.equal(
          peer.sent.length,
          1,
          'The coordinator must answer the acquire',
        ),
      { signal: t.signal },
    );
    peer.deliver({ op: 'acquire', id: 'a', key: 'product:42' });
    await waitFor(
      () =>
        assert.equal(
          peer.sent.length,
          2,
          'The coordinator must answer the acquire that is sent again',
        ),
      { signal: t.signal },
    );

    // Assert: the peer learns why, keeps its connection, and gets the free key on the next try.
    assert.deepEqual(peer.sent, [
      {
        op: 'failed',
        id: 'a',
        message: 'The token file could not be written.',
      },
      { op: 'granted', id: 'a', token: '1' },
    ]);
    assert.equal(peer.closes, 0, 'A failed mint must not close the connection');
  });

  test('a reassertion is rejected, and a later claim of the same key is accepted', async (t) => {
    // Arrange
    const clock = createClock();
    const { coordinator, connect } = coordinatorAfterFailover(
      { failed: 15_000, later: 15_000 },
      clock,
      tokensThatFailOnce(new Error('The token file could not be written.')),
    );
    const failed = connect('failed');
    const later = connect('later');

    // Act: the newer claim fails to mint, then an older claim of the same key arrives.
    failed.deliver({ op: 'reassert', id: 'f', key: 'product:42', token: '9' });
    await waitFor(
      () =>
        assert.equal(
          failed.sent.length,
          1,
          'The coordinator must answer the failed reassertion',
        ),
      { signal: t.signal },
    );
    later.deliver({ op: 'reassert', id: 'l', key: 'product:42', token: '5' });
    failed.deliver({ op: 'reasserted' });
    later.deliver({ op: 'reasserted' });
    const waiter = coordinator.acquire('product:42');

    // Assert: the failed holder is told it lost the key, and the later claim keeps it.
    assert.deepEqual(failed.sent, [{ op: 'rejected', id: 'f' }]);
    assert.equal(
      failed.closes,
      0,
      'A failed mint must not close the connection',
    );
    const asked = watch(waiter);
    // The coordinator works in memory only, so one tick is enough for a grant,
    // as the tick after the release shows.
    await clock.tickAsync(0);
    assert.equal(await coordinator.waiting('product:42'), 1);
    assert.equal(
      asked.now.status,
      'pending',
      'The later claim must hold the key after the recovery',
    );
    assert.deepEqual(later.sent, [], 'The later claim must not be refused');
    later.deliver({ op: 'release', id: 'l' });
    await clock.tickAsync(0);
    assert.equal(
      asked.now.status,
      'fulfilled',
      'The key must pass on once the later claim releases it',
    );
  });
});

describe('The GrantFailedError of a client whose coordinator could not mint a token', () => {
  void test.each(
    [
      {
        failure: 'an error',
        thrown: new Error('The token file could not be written.'),
        printed: 'Caused by: Error: The token file could not be written.\n',
        notes: [],
      },
      {
        failure: 'an error of a native class with a code',
        thrown: Object.assign(new TypeError('The disk is full'), {
          code: 'ENOSPC',
        }),
        printed: 'Caused by: Error: The disk is full\n',
        notes: [],
      },
      {
        failure: 'an error whose name is not native',
        thrown: Object.assign(new Error('no quota'), { name: 'QuotaError' }),
        printed: 'Caused by: Error: no quota\n',
        notes: [],
      },
      {
        failure: 'an error with a message of 1,000,000 characters',
        thrown: new Error('x'.repeat(1_000_000)),
        printed: `Caused by: Error: ${'x'.repeat(4_993)}\n`,
        // The cause prints as 1,000,031 characters with its name and its last line, and report keeps 10,000 of them.
        notes: ['... 990031 more characters ...'],
      },
    ],
    ({ failure, thrown, printed, notes }) =>
      test(`when the token source throws ${failure}, the message says only which key failed, the cause is an Error with the whole message, and report prints the cause once`, async () => {
        // Arrange: a client and a coordinator, each the peer of the other. Only the message of the failure crosses.
        const coordinator = new LockCoordinator({
          tokens: tokensThatFailOnce(thrown),
        });
        const clientEnd = scriptedPeer<LockRequest, LockResponse>(
          async (request) => {
            queueMicrotask(() => {
              coordinatorEnd.deliver(request);
            });
          },
        );
        const coordinatorEnd = scriptedPeer<LockResponse, LockRequest>(
          async (response) => {
            queueMicrotask(() => {
              clientEnd.deliver(response);
            });
          },
        );
        coordinator.serve(coordinatorEnd.connection);
        const client = clientOver({
          connect: async () => clientEnd.connection,
        });

        try {
          // Act
          const error = await client.acquire('product:42').then(
            () => 'The key was granted',
            (reason: unknown) => reason,
          );
          const reported = report(error);

          // Assert
          assert.ok(error instanceof GrantFailedError);
          assert.equal(error.key, 'product:42');
          assert.equal(
            error.message,
            'The lock coordinator could not grant "product:42"',
          );
          assert.deepEqual(error.cause, new Error(thrown.message));
          assert.equal(error.cause.stack, undefined);
          assert.ok('stack' in reported);
          assert.equal(reported.stack.split(printed).length, 2);
          assert.deepEqual(
            reported.stack.match(/\.{3} \d+ more characters \.{3}/g) ?? [],
            notes,
          );
        } finally {
          await client.close();
        }
      }),
  );
});

describe("An acquire that a coordinator answers 'busy' against the protocol", () => {
  void test.each(
    [
      {
        kind: 'with a quote and a backslash',
        key: 'say "hi" \\',
        quoted: String.raw`"say \"hi\" \\"`,
      },
      {
        kind: 'of 128 characters',
        key: 'k'.repeat(128),
        quoted: `"${'k'.repeat(128)}"`,
      },
      {
        kind: 'of 129 characters',
        key: `${'k'.repeat(128)}z`,
        quoted: `"${'k'.repeat(128)}"...`,
      },
    ],
    ({ kind, key, quoted }) =>
      test(`the message quotes a key ${kind} and keeps at most 128 characters of it`, async () => {
        // Arrange
        const peer = scriptedPeer<LockRequest, LockResponse>(
          async (request) => {
            if (request.op !== 'acquire') return;
            queueMicrotask(() => {
              peer.deliver({ op: 'busy', id: request.id });
            });
          },
        );
        const client = clientOver({ connect: async () => peer.connection });

        try {
          // Act
          const acquiring = client.acquire(key);

          // Assert
          await assert.rejects(acquiring, {
            message: `The lock coordinator answered 'busy' to an acquire of key ${quoted}.`,
          });
        } finally {
          await client.close();
        }
      }),
  );
});

describe('A request whose epoch has no tokens left', () => {
  // Kept as a double: no test can mint 2^32 tokens, so the token source throws what EpochTokenSource throws at its end.
  test('the coordinator reports the exhausted epoch once, answers nothing, and keeps the connection', async (t) => {
    // Arrange
    const exhausted: TokenSource = {
      async next() {
        throw new EpochExhaustedError(7n);
      },
    };
    let reports = 0;
    const coordinator = new LockCoordinator({
      tokens: exhausted,
      onTokensExhausted: () => {
        reports++;
      },
    });
    const peer = scriptedPeer<LockResponse, LockRequest>();
    coordinator.serve(peer.connection);

    // Act
    peer.deliver({ op: 'acquire', id: 'a', key: 'product:42' });
    await waitFor(
      () =>
        assert.equal(
          reports,
          1,
          'The coordinator must report the exhausted epoch',
        ),
      { signal: t.signal },
    );

    // Assert: the leader steps down instead, so the request is answered as on a lost connection.
    assert.equal(reports, 1, 'The coordinator must report the exhausted epoch');
    assert.deepEqual(
      peer.sent,
      [],
      'The coordinator must not answer the request',
    );
    assert.equal(
      peer.closes,
      0,
      'The step-down closes the connection, not the session',
    );
  });
});
