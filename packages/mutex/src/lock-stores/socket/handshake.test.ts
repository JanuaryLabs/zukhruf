import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, connect } from 'node:net';
import { describe } from 'node:test';

import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { Server } from '@zukhruf/net';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';

import { isRecord } from '../../shared/is-record.ts';
import { directorySocket } from '../../testing/directory-socket.ts';
import { linesOf } from '../../testing/lines-of.ts';
import { onUnixSockets } from '../../testing/on-unix-sockets.ts';
import { outcome } from '../../testing/outcome.ts';
import { isLockRequest } from '../remote/protocol.ts';
import { PROTOCOL_VERSION } from './handshake.ts';
import { ProtocolVersionError } from './index.ts';
import { socketElection } from './socket-election.ts';
import { type SocketRole, SocketStore } from './socket-store.ts';

/**
 * A stand-in leader on the store's socket path. It reads each line of each
 * connection and lets `answer` reply or hang up, as a leader that runs
 * another version would.
 */
const standInLeader = (
  directory: string,
  answer: (peer: Socket, line: string) => void,
) =>
  new Server((peer) => {
    linesOf(peer).on('line', (line) => answer(peer, line));
  }).serve(directorySocket(directory));

/** Sends `line` to the leader on the socket path, and reads its one answer before the connection ends. */
async function askLeader(directory: string, line: string, signal: AbortSignal) {
  const socket = connect(directorySocket(directory).address.path);
  await once(socket, 'connect');
  socket.write(`${line}\n`);
  const lines: string[] = [];
  linesOf(socket).on('line', (answer) => {
    lines.push(answer);
  });
  // A leader that wrongly keeps the peer never hangs up, and the test's limit ends the wait.
  await untilAborted(once(socket, 'close'), signal);
  socket.destroy();
  return lines;
}

/** Whether `line` is a hello in this protocol, exactly as a store sends it. */
function isHello(line: string) {
  try {
    const hello: unknown = JSON.parse(line);
    return (
      typeof hello === 'object' &&
      hello !== null &&
      'op' in hello &&
      hello.op === 'hello' &&
      'version' in hello &&
      hello.version === PROTOCOL_VERSION
    );
  } catch {
    return false;
  }
}

describe('Socket store protocol handshake', () => {
  test(
    'a store whose leader speaks another protocol version fails its acquire, naming both versions',
    onUnixSockets,
    async () => {
      // Arrange: a leader that holds the term answers every hello with its own version, 99.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using _term = await socketElection(
        directory.path,
        globalThis,
      ).campaign();
      await using _leader = await standInLeader(
        directory.path,
        (peer, line) => {
          // It answers only a well-formed hello, so a store that sends anything else fails another way.
          if (isHello(line)) {
            peer.end(`${JSON.stringify({ op: 'refused', version: 99 })}\n`);
          } else {
            peer.destroy();
          }
        },
      );
      await using store = new SocketStore(directory.path, {
        clock: globalThis,
      });

      // Act
      const result = await outcome(store.acquire('product:42'));

      // Assert
      assert.ok(result instanceof ProtocolVersionError, String(result));
      assert.equal(result.theirs, 99);
      assert.match(result.message, /version 99/);
      assert.equal(result.ours, PROTOCOL_VERSION);
      assert.match(result.message, new RegExp(`version ${PROTOCOL_VERSION}`));
    },
  );

  test(
    'a store whose leader hangs up while it stops leads in its place',
    onUnixSockets,
    async (t) => {
      // Arrange: a stopping leader hangs up on the hello and ends its term a moment later, as a real shutdown does.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const term = await socketElection(directory.path, globalThis).campaign();
      assert.ok(term, 'The stand-in must win the first term');
      await using _leader = await standInLeader(directory.path, (peer) => {
        peer.destroy();
        setTimeout(() => void term.resign(), 100);
      });
      await using store = new SocketStore(directory.path, {
        clock: globalThis,
      });
      const roles: SocketRole[] = [];
      store.on('role', (role) => {
        roles.push(role);
      });

      try {
        // Act
        const result = await outcome(
          store.acquire('product:42', {
            signal: t.signal,
          }),
        );

        // Assert
        assert.equal(result, 'granted');
        assert.deepEqual(roles, ['leader']);
      } finally {
        await term.resign();
      }
    },
  );

  test(
    'a store that reaches a hung-up socket with no leader behind it leads',
    onUnixSockets,
    async (t) => {
      // Arrange: something hangs up on the socket path, but nobody holds the term.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using _leader = await standInLeader(directory.path, (peer) => {
        peer.destroy();
      });
      await using store = new SocketStore(directory.path, {
        clock: globalThis,
      });
      const roles: SocketRole[] = [];
      store.on('role', (role) => {
        roles.push(role);
      });

      // Act
      const result = await outcome(
        store.acquire('product:42', {
          signal: t.signal,
        }),
      );

      // Assert
      assert.equal(result, 'granted');
      assert.deepEqual(roles, ['leader']);
    },
  );

  void test.each(
    [
      [
        'a hello of another protocol version',
        JSON.stringify({ op: 'hello', version: 99 }),
      ],
      ['a hello with no protocol version', JSON.stringify({ op: 'hello' })],
      [
        'a hello of protocol version 3 with a session',
        JSON.stringify({ op: 'hello', version: 3, session: 'peer' }),
      ],
      [
        'a hello of a later protocol version with a session',
        JSON.stringify({
          op: 'hello',
          version: PROTOCOL_VERSION + 1,
          session: 'peer',
        }),
      ],
      [
        'a hello of this protocol version with no session',
        JSON.stringify({ op: 'hello', version: PROTOCOL_VERSION }),
      ],
      [
        'a hello of this protocol version with an empty session',
        JSON.stringify({ op: 'hello', version: PROTOCOL_VERSION, session: '' }),
      ],
      [
        'a hello of this protocol version with a session that is not text',
        JSON.stringify({ op: 'hello', version: PROTOCOL_VERSION, session: 5 }),
      ],
      ['a line that is not JSON', 'not json'],
      [
        'a lock request with no hello',
        JSON.stringify({ op: 'acquire', id: 'x', key: 'product:42' }),
      ],
    ] as const,
    ([what, line]) =>
      test(
        `a leader refuses a process that opens with ${what}, and its followers keep working`,
        onUnixSockets,
        async (t) => {
          // Arrange: a real leader serves the directory, and a follower uses it.
          await using directory = await new TemporaryFiles().directory(
            'mutex-test-',
          );
          await using leader = new SocketStore(directory.path, {
            clock: globalThis,
          });
          await (await leader.acquire('warm-up'))[Symbol.asyncDispose]();
          await using follower = new SocketStore(directory.path, {
            clock: globalThis,
          });
          await (await follower.acquire('warm-up'))[Symbol.asyncDispose]();

          // Act
          const answers = await askLeader(directory.path, line, t.signal);

          // Assert: the leader names its own version and hangs up on that process only.
          assert.equal(answers.length, 1);
          // The parse of an empty text throws.
          const [answer = ''] = answers;
          const refusal: unknown = JSON.parse(answer);
          assert.ok(isRecord(refusal), answer);
          assert.equal(refusal.op, 'refused', answer);
          assert.equal(refusal.version, PROTOCOL_VERSION, answer);
          assert.equal(
            await outcome(follower.acquire('product:42')),
            'granted',
          );
        },
      ),
  );

  test(
    'a store hung up on during a failover follows the leader that took over',
    onUnixSockets,
    async (t) => {
      // Arrange: when the store says hello, the stopping leader lets another
      // store take over, and only then hangs up. The stand-in serves no
      // election pipe, as a leader of a published version does, so the store
      // cannot see it leave and waits for its answer. (A leader that the store
      // observes ending its term is left at once, and the store then races
      // the successor for the free term, ADR 0031.)
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using successor = new SocketStore(directory.path, {
        clock: globalThis,
      });
      let stopping = true;
      await using _leader = await standInLeader(directory.path, (peer) => {
        // Only the store's hello finds the leader stopping; it hangs up on everyone after that.
        if (!stopping) {
          peer.destroy();
          return;
        }
        stopping = false;
        void (async () => {
          await (await successor.acquire('warm-up'))[Symbol.asyncDispose]();
          peer.destroy();
        })();
      });
      await using store = new SocketStore(directory.path, {
        clock: globalThis,
      });
      const roles: SocketRole[] = [];
      store.on('role', (role) => {
        roles.push(role);
      });

      // Act
      const result = await outcome(
        store.acquire('product:42', { signal: t.signal }),
      );

      // Assert: the hang-up came from a leader that stopped, so the store follows its successor.
      assert.equal(result, 'granted');
      assert.deepEqual(roles, ['follower']);
    },
  );

  test(
    'a holder hung up on by its stopping leader keeps its key from a successor that already leads',
    onUnixSockets,
    async () => {
      // Arrange: the store holds a key from the stand-in leader. When the
      // store connects again, the stand-in keeps that hello unanswered,
      // because it stops, and a successor takes its term over. The stand-in
      // ends its term before the store connects again, so the store finds no
      // leader to observe and waits for the answer. (A leader that the store
      // observes ending its term is left at once, and the store then races
      // the successor for the free term, ADR 0031.)
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const term = await socketElection(directory.path, globalThis).campaign();
      assert.ok(term, 'The stand-in must win the first term');
      let hellos = 0;
      let first: Socket | undefined;
      const reconnected = Promise.withResolvers<Socket>();
      await using _leader = await standInLeader(
        directory.path,
        (peer, line) => {
          if (isHello(line)) {
            hellos++;
            if (hellos === 1) {
              first = peer;
              peer.write(`${JSON.stringify({ op: 'welcome' })}\n`);
            } else if (hellos === 2) reconnected.resolve(peer);
            else peer.destroy();
            return;
          }
          const request: unknown = JSON.parse(line);
          if (isLockRequest(request) && request.op === 'acquire') {
            const token = String((term.epoch << 32n) | 1n);
            peer.write(
              `${JSON.stringify({ op: 'granted', id: request.id, token })}\n`,
            );
          }
        },
      );
      await using store = new SocketStore(directory.path, {
        clock: globalThis,
      });
      await using successor = new SocketStore(directory.path, {
        clock: globalThis,
      });
      const lease = await store.acquire('product:42');
      const journal: string[] = [];

      // Act: the stand-in stops while the store holds the key, and the
      // successor leads before the stand-in hangs up on the store.
      await term.resign();
      first?.destroy();
      const hungUp = await reconnected.promise;
      const leading = once(successor, 'role');
      const waiting = outcome(
        successor.acquire('product:42').then((granted) => {
          journal.push('waiter:enter');
          return granted;
        }),
      );
      const role: unknown = (await leading)[0];
      assert.equal(
        role,
        'leader',
        'The successor must lead before the hang-up',
      );
      hungUp.destroy();
      // Another key is granted only after the recovery. After it, the
      // successor would grant the waiter if the store had not reasserted its key.
      await (await successor.acquire('other'))[Symbol.asyncDispose]();
      const kept = !lease.signal.aborted;
      journal.push('holder:leave');
      await lease[Symbol.asyncDispose]();
      const waited = await waiting;

      // Assert: the store reasserted its key in time, so the waiter waited for the release.
      assert.deepEqual(
        journal,
        ['holder:leave', 'waiter:enter'],
        'A waiter entered while the holder still held the key',
      );
      assert.ok(kept, 'The holder must keep its key across the failover');
      assert.equal(waited, 'granted');
    },
  );

  test(
    'a leader reads a request that arrives with the hello in one piece',
    onUnixSockets,
    async (t) => {
      // Arrange: a real leader serves the directory.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using leader = new SocketStore(directory.path, {
        clock: globalThis,
      });
      await (await leader.acquire('warm-up'))[Symbol.asyncDispose]();
      const socket = connect(directorySocket(directory.path).address.path);
      await once(socket, 'connect');
      const answers: string[] = [];
      linesOf(socket).on('line', (line) => {
        answers.push(line);
      });

      try {
        // Act: the hello and an acquire leave in one write.
        socket.write(
          `${JSON.stringify({ op: 'hello', version: PROTOCOL_VERSION, session: 'peer' })}\n${JSON.stringify({ op: 'acquire', id: 'a', key: 'product:42' })}\n`,
        );

        // Assert: the leader welcomes the peer and still sees the request behind the hello.
        await waitFor(
          () => assert.ok(answers.length >= 2, `Got ${answers.join(' | ')}`),
          { signal: t.signal },
        );
        assert.deepEqual(
          answers.map((line) => {
            const answer: unknown = JSON.parse(line);
            return isRecord(answer) ? answer.op : answer;
          }),
          ['welcome', 'granted'],
        );
      } finally {
        socket.destroy();
      }
    },
  );

  test(
    'a store that closes while its leader never answers the hello gives the connection up',
    onUnixSockets,
    async (t) => {
      // Arrange: a leader that holds the term reads the hello and never answers.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using _term = await socketElection(
        directory.path,
        globalThis,
      ).campaign();
      const peerClosed = new Latch();
      const greeted = new Latch();
      await using _leader = await standInLeader(directory.path, (peer) => {
        greeted.open();
        peer.once('close', () => peerClosed.open());
      });
      const store = new SocketStore(directory.path, {
        clock: globalThis,
      });
      const acquiring = outcome(store.acquire('product:42'));
      // The store must say hello.
      await untilAborted(greeted.wait(), t.signal);

      // Act
      await store[Symbol.asyncDispose]();

      // Assert: closing does not wait for an answer that never comes, and the connection is closed.
      assert.ok(Error.isError(await acquiring));
      // The store must close the connection.
      await untilAborted(peerClosed.wait(), t.signal);
    },
  );

  test(
    'a leader lets go of a peer it refused, even one that keeps its side open',
    onUnixSockets,
    async (t) => {
      // Arrange: a real leader, and a peer that opens with another version and never hangs up.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using leader = new SocketStore(directory.path, {
        clock: globalThis,
      });
      await (await leader.acquire('warm-up'))[Symbol.asyncDispose]();
      const socket = connect({
        path: directorySocket(directory.path).address.path,
        allowHalfOpen: true,
      });
      await once(socket, 'connect');
      const released = new Latch();
      // Writing to a leader that let go fails; writing to one that only paused its side does not.
      socket.on('error', () => released.open());
      socket.on('close', () => released.open());
      socket.resume();

      // Act: after its hello, the peer keeps writing instead of hanging up.
      socket.write(`${JSON.stringify({ op: 'hello', version: 99 })}\n`);
      const writing = setInterval(() => {
        if (socket.writable) socket.write('more\n');
      }, 10);

      try {
        // Assert
        // The leader must close its side of a peer it refused.
        await untilAborted(released.wait(), t.signal);
      } finally {
        clearInterval(writing);
        socket.destroy();
      }
    },
  );
});
