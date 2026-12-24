import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type Socket, connect, createServer } from 'node:net';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { ConnectionClosedError } from '@zukhruf/rpc';

import { SocketConnection } from './socket-connection.ts';

describe('Socket connection', () => {
  test("a peer that dies while this side writes is reported as closed, with the socket's error as the reason, not thrown", async (t) => {
    // Arrange: a connection whose peer accepts and then destroys its end at once.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mutex-test-${randomUUID()}`
        : join(directory.path, 'peer.sock');
    const peers: Socket[] = [];
    const server = createServer((peer) => {
      peers.push(peer);
      peer.destroy();
    });
    server.listen(socketPath);
    await once(server, 'listening');
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const connection = new SocketConnection<{ n: number }>(socket);
    let closed = false;
    let reason: unknown;
    const closing = new Latch();
    connection.once('close', (why) => {
      closed = true;
      reason = why;
      closing.open();
    });

    try {
      // Act: keep writing until the dead peer makes a write fail.
      for (let n = 0; n < 1000 && !closed; n++) {
        try {
          await connection.send({ n });
        } catch (error) {
          if (!(error instanceof ConnectionClosedError)) throw error;
        }
      }

      // Assert: the loss arrives as `close`, and the process did not crash.
      // The connection must report the dead peer as closed.
      await untilAborted(closing.wait(), t.signal);
      assert.equal(closed, true);
      // rpc ADR 0007: the reason is the error that ended the socket.
      assert.ok(Error.isError(reason));
      assert.equal(reason, socket.errored);
    } finally {
      socket.destroy();
      server.close();
    }
  });

  test('a line that is not JSON closes the connection, and a send after it fails with ConnectionClosedError', async (t) => {
    // Arrange: a connection whose peer the test writes for.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mutex-test-${randomUUID()}`
        : join(directory.path, 'peer.sock');
    const accepted = Promise.withResolvers<Socket>();
    const server = createServer((peer) => accepted.resolve(peer));
    server.listen(socketPath);
    await once(server, 'listening');
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const connection = new SocketConnection<{ n: number }>(socket);
    const closing = new Latch();
    connection.once('close', () => closing.open());
    const peer = await untilAborted(accepted.promise, t.signal);

    try {
      // Act
      peer.write('not json\n');
      // The connection reports that it closed.
      await untilAborted(closing.wait(), t.signal);

      // Assert
      await assert.rejects(connection.send({ n: 1 }), ConnectionClosedError);
    } finally {
      peer.destroy();
      socket.destroy();
      server.close();
    }
  });

  test('a send after the peer ended its side fails with ConnectionClosedError', async (t) => {
    // Arrange: a connection whose peer the test ends.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mutex-test-${randomUUID()}`
        : join(directory.path, 'peer.sock');
    const accepted = Promise.withResolvers<Socket>();
    const server = createServer((peer) => accepted.resolve(peer));
    server.listen(socketPath);
    await once(server, 'listening');
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const connection = new SocketConnection<{ n: number }>(socket);
    const ended = once(socket, 'end');
    const peer = await untilAborted(accepted.promise, t.signal);

    try {
      // Act
      peer.end();
      await untilAborted(ended, t.signal);
      const sending = connection.send({ n: 1 });

      // Assert
      await assert.rejects(sending, (error) => {
        assert.ok(error instanceof ConnectionClosedError);
        assert.ok(isErrno(error.cause, 'ERR_STREAM_WRITE_AFTER_END'));
        return true;
      });
    } finally {
      peer.destroy();
      socket.destroy();
      server.close();
    }
  });

  test('the sends that wait when the peer closes with unread bytes fail with ConnectionClosedError', async (t) => {
    // Arrange: a peer that reads nothing, and messages larger than the buffer of the socket.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mutex-test-${randomUUID()}`
        : join(directory.path, 'peer.sock');
    const accepted = Promise.withResolvers<Socket>();
    const server = createServer({ pauseOnConnect: true }, (peer) =>
      accepted.resolve(peer),
    );
    server.listen(socketPath);
    await once(server, 'listening');
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const connection = new SocketConnection<string>(socket);
    const peer = await untilAborted(accepted.promise, t.signal);
    const message = 'x'.repeat(8_000_000);

    try {
      const sending = Promise.allSettled([
        connection.send(message),
        connection.send(message),
      ]);

      // Act
      peer.destroy();
      const outcomes = await untilAborted(sending, t.signal);

      // Assert
      for (const outcome of outcomes) {
        assert.ok(outcome.status === 'rejected');
        assert.ok(outcome.reason instanceof ConnectionClosedError);
      }
    } finally {
      peer.destroy();
      socket.destroy();
      server.close();
    }
  });

  test('an empty line between two messages gives no message, and the connection stays open', async (t) => {
    // Arrange: a connection whose peer the test writes for.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mutex-test-${randomUUID()}`
        : join(directory.path, 'peer.sock');
    const accepted = Promise.withResolvers<Socket>();
    const server = createServer((peer) => accepted.resolve(peer));
    server.listen(socketPath);
    await once(server, 'listening');
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const connection = new SocketConnection<{ n: number }>(socket);
    const messages: unknown[] = [];
    const second = Promise.withResolvers<void>();
    let closed = false;
    connection.once('close', () => {
      closed = true;
      second.resolve();
    });
    connection.on('message', (message) => {
      messages.push(message);
      if (messages.length === 2) second.resolve();
    });
    const peer = await untilAborted(accepted.promise, t.signal);

    try {
      // Act
      peer.write('{"n":1}\n\n \t\n{"n":2}\n');
      await untilAborted(second.promise, t.signal);

      // Assert
      assert.deepEqual(messages, [{ n: 1 }, { n: 2 }]);
      await connection.send({ n: 3 });
      assert.equal(closed, false);
    } finally {
      peer.destroy();
      socket.destroy();
      server.close();
    }
  });

  test('a null line is a message, and the message after it arrives', async (t) => {
    // Arrange: a connection whose peer the test writes for.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mutex-test-${randomUUID()}`
        : join(directory.path, 'peer.sock');
    const accepted = Promise.withResolvers<Socket>();
    const server = createServer((peer) => accepted.resolve(peer));
    server.listen(socketPath);
    await once(server, 'listening');
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const connection = new SocketConnection<{ n: number }>(socket);
    const messages: unknown[] = [];
    const second = Promise.withResolvers<void>();
    let closed = false;
    connection.once('close', () => {
      closed = true;
      second.resolve();
    });
    connection.on('message', (message) => {
      messages.push(message);
      if (messages.length === 2) second.resolve();
    });
    const peer = await untilAborted(accepted.promise, t.signal);

    try {
      // Act
      peer.write('null\n{"n":1}\n');
      await untilAborted(second.promise, t.signal);

      // Assert
      assert.deepEqual(messages, [null, { n: 1 }]);
      assert.equal(closed, false);
    } finally {
      peer.destroy();
      socket.destroy();
      server.close();
    }
  });

  test('a message cut across two writes of the peer arrives once, whole', async (t) => {
    // Arrange: a connection whose peer the test writes for.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mutex-test-${randomUUID()}`
        : join(directory.path, 'peer.sock');
    const accepted = Promise.withResolvers<Socket>();
    const server = createServer((peer) => accepted.resolve(peer));
    server.listen(socketPath);
    await once(server, 'listening');
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const connection = new SocketConnection<{ n: number }>(socket);
    const messages: unknown[] = [];
    const first = Promise.withResolvers<void>();
    let closed = false;
    connection.once('close', () => {
      closed = true;
      first.resolve();
    });
    connection.on('message', (message) => {
      messages.push(message);
      first.resolve();
    });
    // Listens after the connection's own reader, so a chunk seen here was read by the connection first.
    const headRead = Promise.withResolvers<void>();
    socket.once('data', () => headRead.resolve());
    const peer = await untilAborted(accepted.promise, t.signal);
    // A connection that closed at the head fails the assertions, not the peer's next write.
    peer.on('error', () => {});

    try {
      // Act
      peer.write('{"n":');
      await untilAborted(headRead.promise, t.signal);
      peer.write('1}\n');
      await untilAborted(first.promise, t.signal);

      // Assert
      assert.deepEqual(messages, [{ n: 1 }]);
      await connection.send({ n: 2 });
      assert.equal(closed, false);
    } finally {
      peer.destroy();
      socket.destroy();
      server.close();
    }
  });

  test('a message that JSON cannot encode throws its TypeError at the send, writes nothing, and the next message arrives', async (t) => {
    // Arrange: a connection whose peer the test reads.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mutex-test-${randomUUID()}`
        : join(directory.path, 'peer.sock');
    const accepted = Promise.withResolvers<Socket>();
    const server = createServer((peer) => accepted.resolve(peer));
    server.listen(socketPath);
    await once(server, 'listening');
    const socket = connect(socketPath);
    await once(socket, 'connect');
    const connection = new SocketConnection<{ n: number | bigint }>(socket);
    const peer = await untilAborted(accepted.promise, t.signal);
    let received = '';
    const lineRead = Promise.withResolvers<void>();
    peer.on('data', (chunk: Buffer) => {
      received += chunk.toString();
      if (received.includes('\n')) lineRead.resolve();
    });

    try {
      // Act
      const refused = () => connection.send({ n: 1n });

      // Assert
      assert.throws(refused, TypeError);
      await connection.send({ n: 2 });
      await untilAborted(lineRead.promise, t.signal);
      assert.equal(received, '{"n":2}\n');
    } finally {
      peer.destroy();
      socket.destroy();
      server.close();
    }
  });
});
