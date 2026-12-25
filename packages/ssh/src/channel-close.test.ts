import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Duplex, addAbortSignal } from 'node:stream';

import { createClock } from '@sinonjs/fake-timers';
import ssh2 from 'ssh2';

import { Latch } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import { Client, OpenChannelError } from './index.ts';
import { hostKey } from './testing/host-key.ts';

void test('a stream of dial that is destroyed while the server still writes sends no CHANNEL_WINDOW_ADJUST after its CHANNEL_CLOSE, which a server on golang.org/x/crypto/ssh answers with the end of the connection', async () => {
  // Arrange
  // An ssh2 server, whose debug output shows each message that comes to
  // it, after a timestamp. OpenSSH and ssh2 ignore an adjust of a closed
  // channel, so only the wire shows the defect.
  const inbound: string[] = [];
  const closed = new Latch();
  const ended = new Latch();
  const server = new ssh2.Server(
    {
      hostKeys: [hostKey()],
      debug: (line) => {
        const message = /Inbound: (CHANNEL_\w+)/.exec(line)?.[1];
        if (message === undefined) return;
        inbound.push(message);
        if (message === 'CHANNEL_CLOSE') closed.open();
      },
    },
    (connection) => {
      connection.once('close', () => ended.open());
      connection.on('authentication', (context) => context.accept());
      let opened = 0;
      connection.on('tcpip', (accept, reject) => {
        opened += 1;
        if (opened > 1) {
          reject();
          return;
        }
        // Four windows of the client, so that the data that comes after
        // the close of the client fills its window past the threshold of
        // an adjust (1 MiB of 2 MiB, ssh2 1.17.0 Channel.js:15-16).
        accept().write(Buffer.alloc(8 * 1024 * 1024));
      });
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address instanceof Object);
    await using client = await Client.dial(`127.0.0.1:${address.port}`, {
      user: 'test',
      auth: [{ type: 'password', password: 'test' }],
      hostKey: () => undefined,
      clock: createClock(),
    });
    const stream = await client.dial('tcp', '127.0.0.1:1');

    // Act
    // The break destroys the stream after the first chunk, as a reader
    // that stops following a log does.
    for await (const _chunk of stream) break;
    await closed.wait();
    // The refusal of a second dial comes after the CHANNEL_CLOSE of the
    // server, at which ssh2 sends no more adjusts (utils.js:64-65), so each
    // adjust is on the wire before the DISCONNECT of the close.
    await assert.rejects(client.dial('tcp', '127.0.0.1:1'), OpenChannelError);
    await client.close();
    await ended.wait();

    // Assert
    // The CHANNEL_OPEN is the second dial.
    assert.deepEqual(inbound.slice(inbound.indexOf('CHANNEL_CLOSE')), [
      'CHANNEL_CLOSE',
      'CHANNEL_OPEN',
    ]);
  } finally {
    server.close();
  }
});

/** An ssh2 server on 127.0.0.1 that accepts every user and each direct-tcpip channel, and never reads a channel. */
async function startSilentServer() {
  const accepted = Promise.withResolvers<{
    connection: ssh2.Connection;
    channel: ssh2.ServerChannel;
  }>();
  const server = new ssh2.Server({ hostKeys: [hostKey()] }, (connection) => {
    connection.on('authentication', (context) => context.accept());
    connection.on('tcpip', (accept) => {
      accepted.resolve({ connection, channel: accept() });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address instanceof Object);
  return {
    address: `127.0.0.1:${address.port}`,
    /** The first channel, and its connection. */
    accepted: accepted.promise,
    [Symbol.dispose]: () => void server.close(),
  };
}

const gaveUp = new Error('the caller gave up');

void test.each(
  [
    {
      name: 'destroy(error) fails with that error',
      end: (stream: Duplex) => stream.destroy(gaveUp),
      expected: (error: unknown) => error === gaveUp,
    },
    {
      name: "destroy() fails with Node's ERR_STREAM_DESTROYED",
      end: (stream: Duplex) => stream.destroy(),
      expected: {
        name: 'Error',
        code: 'ERR_STREAM_DESTROYED',
        message: 'Cannot call write after a stream was destroyed',
      },
    },
    {
      name: 'the abort of a signal of addAbortSignal() fails with an AbortError whose cause is the reason',
      end: (stream: Duplex) =>
        addAbortSignal(AbortSignal.abort(gaveUp), stream),
      expected: { name: 'AbortError', code: 'ABORT_ERR', cause: gaveUp },
    },
    {
      name: 'the loss of the connection fails with the error of the loss',
      end: (_stream: Duplex, connection: ssh2.Connection) => connection.end(),
      expected: { message: 'ssh: the connection was lost' },
    },
    {
      name: 'the close of the channel by the server fails with the error of the closed channel',
      end: (
        stream: Duplex,
        _connection: ssh2.Connection,
        channel: ssh2.ServerChannel,
      ) => {
        channel.close();
        // The stream fails its writes only at the end of its data, which
        // comes only to a reader.
        stream.resume();
      },
      expected: { message: 'ssh: the channel is closed' },
    },
  ],
  ({ name, end, expected }) =>
    test(`a write that waits for window at ${name}, once, as does the write after it, and a write that the channel took does not fail`, async () => {
      // Arrange
      using server = await startSilentServer();
      await using client = await Client.dial(server.address, {
        user: 'test',
        auth: [{ type: 'password', password: 'test' }],
        hostKey: () => undefined,
        clock: createClock(),
      });
      const stream = await client.dial('tcp', '127.0.0.1:1');
      stream.on('error', () => {});
      const closed = new Latch();
      stream.once('close', () => closed.open());
      const results: { write: string; error: unknown }[] = [];
      const settle = (write: string) => (error: unknown) => {
        results.push({ write, error });
      };
      await new Promise<void>((resolve) => {
        stream.write('ping', (error) => {
          settle('taken')(error);
          resolve();
        });
      });
      // The server gives no more window than ssh2 1.17.0 buffers for a channel
      // that nothing reads (2 MiB, Channel.js:15), so this write cannot end.
      stream.write(Buffer.alloc(10 * 1024 * 1024), settle('waiting'));
      stream.write('ping', settle('buffered'));
      const { connection, channel } = await server.accepted;

      // Act
      end(stream, connection, channel);

      // Assert
      // The close comes after the callback of each write, so a write that
      // never settles is absent here and does not hang the test.
      await closed.wait();
      await client.close();
      assert.deepEqual(
        results.map(({ write }) => write),
        ['taken', 'waiting', 'buffered'],
      );
      const [taken, ...failed] = results;
      assert.equal(taken?.error, null);
      for (const { error } of failed) {
        assert.throws(() => {
          throw error;
        }, expected);
      }
    }),
);

void test('a write that the channel took in the tick of the destroy does not fail', async () => {
  // Arrange
  using server = await startSilentServer();
  await using client = await Client.dial(server.address, {
    user: 'test',
    auth: [{ type: 'password', password: 'test' }],
    hostKey: () => undefined,
    clock: createClock(),
  });
  const stream = await client.dial('tcp', '127.0.0.1:1');
  const closed = new Latch();
  stream.once('close', () => closed.open());
  const results: unknown[] = [];

  // Act
  stream.write('ping', (error) => {
    results.push(error);
  });
  stream.destroy();

  // Assert
  await closed.wait();
  assert.deepEqual(results, [null]);
});
