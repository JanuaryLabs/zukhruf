import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, connect } from 'node:net';
import { describe } from 'node:test';

import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { Server } from '@zukhruf/net';
import { test } from '@zukhruf/parameterized-test';

import { isRecord } from '../../shared/is-record.ts';
import { directorySocket } from '../../testing/directory-socket.ts';
import { linesOf } from '../../testing/lines-of.ts';
import { onUnixSockets } from '../../testing/on-unix-sockets.ts';
import { outcome } from '../../testing/outcome.ts';
import { PROTOCOL_VERSION } from './handshake.ts';
import { ProtocolVersionError } from './index.ts';
import { socketElection } from './socket-election.ts';
import { SocketStore } from './socket-store.ts';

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

  void test.each(
    [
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
});
