import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, connect } from 'node:net';
import type { Duplex, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { setImmediate as nextMacrotask } from 'node:timers/promises';

import ssh2 from 'ssh2';

import { Latch } from '@zukhruf/async';
import { Server, TcpEndpoint } from '@zukhruf/net';
import { test } from '@zukhruf/parameterized-test';

import {
  type GlobalRequest,
  type IncomingChannel,
  PrivateKey,
  type ServerConfig,
  ServerConn,
  type ServerSession,
} from './index.ts';
import { hostKey } from './testing/host-key.ts';

// The parts of an ssh2 1.17.0 client that send a global request
// (lib/protocol/Protocol.js:1108-1126). Its _callbacks take the answers in the
// order of the requests (lib/client.js:501-508).
declare module 'ssh2' {
  interface Client {
    readonly _protocol: ClientProtocol;
  }
  interface ClientProtocol {
    openssh_noMoreSessions(wantReply: boolean): void;
    readonly _packetRW: {
      readonly write: {
        readonly allocStart: number;
        alloc(length: number): Buffer;
        finalize(packet: Buffer): Buffer;
      };
    };
    readonly _cipher: { encrypt(packet: Buffer): void };
  }
}

const channelClosed = 'ssh: the channel is closed';

// The client gives no more window than ssh2 1.17.0 buffers for a channel that
// nothing reads (2 MiB, Channel.js:15), so a write of this size waits.
const moreThanTheWindow = 10 * 1024 * 1024;

interface Rig extends AsyncDisposable {
  /** An ssh2 client. It reads a channel only when the test does. */
  readonly client: ssh2.Client;
  readonly socket: Socket;
  /** The server's side of the socket. */
  readonly transport: Socket;
  readonly conn: ServerConn;
  nextChannel(): Promise<IncomingChannel>;
  /** Resolves when the connection of the server ended. */
  ended(): Promise<void>;
}

/** An ssh2 client that is logged in to a ServerConn. `beforeLogin` runs between its key exchange and its login. */
async function connected(
  config: Pick<ServerConfig, 'globalRequest'> = {},
  beforeLogin: (client: ssh2.Client) => void = () => {},
): Promise<Rig> {
  const accepted = Promise.withResolvers<Pick<Rig, 'conn' | 'transport'>>();
  const serving = await new Server((socket) => {
    ServerConn.handshake(socket, {
      hostKeys: [PrivateKey.parse(Buffer.from(hostKey()))],
      password: () => {},
      ...config,
    }).then(
      (conn) => accepted.resolve({ conn, transport: socket }),
      accepted.reject,
    );
  }).serve(new TcpEndpoint());
  const socket = connect(serving.address.port, '127.0.0.1');
  const client = new ssh2.Client();
  // The reset of a test comes to its own client as an error.
  client.on('error', () => {});
  client.once('handshake', () => beforeLogin(client));
  client.connect({ sock: socket, username: 'test', password: 'test' });
  const { conn, transport } = await accepted.promise;
  const channels = conn.channels()[Symbol.asyncIterator]();
  return {
    client,
    socket,
    transport,
    conn,
    async nextChannel() {
      const next = await channels.next();
      assert.ok(!next.done, 'the connection ended');
      return next.value;
    },
    async ended() {
      const next = await channels.next();
      assert.ok(next.done, 'the client opened another channel');
    },
    async [Symbol.asyncDispose]() {
      client.destroy();
      await serving.close();
    },
  };
}

/** Sends SSH_MSG_GLOBAL_REQUEST (RFC 4254 §4). ssh2 has no method for a name of the caller. */
function sendGlobalRequest(
  client: ssh2.Client,
  name: string,
  wantReply: boolean,
  payload: Buffer,
): void {
  const { _packetRW, _cipher } = client._protocol;
  const { write } = _packetRW;
  const start = write.allocStart;
  const packet = write.alloc(1 + 4 + name.length + 1 + payload.length);
  packet[start] = 80;
  packet.writeUInt32BE(name.length, start + 1);
  packet.write(name, start + 5, 'latin1');
  packet[start + 5 + name.length] = wantReply ? 1 : 0;
  payload.copy(packet, start + 6 + name.length);
  _cipher.encrypt(write.finalize(packet));
}

/** The answer to the next global request that the client sends: the data of a success, or 'refused'. */
function nextAnswer(client: ssh2.Client): Promise<string> {
  const callbacks: unknown = Reflect.get(client, '_callbacks');
  assert.ok(Array.isArray(callbacks));
  return new Promise((resolve) => {
    callbacks.push((failed: boolean | Error, data?: Buffer | null) => {
      resolve(failed === false ? (data?.toString() ?? '') : 'refused');
    });
  });
}

/** Asks for a listen on a port that the server chooses, and gives that port. */
function listenOnAnyPort(client: ssh2.Client): Promise<number> {
  return new Promise((resolve, reject) => {
    client.forwardIn('127.0.0.1', 0, (error, port) => {
      if (error) reject(error);
      else resolve(port);
    });
  });
}

/** The next request of a reader of requests(), which must be a tcpip-forward. */
async function nextListen(
  reader: AsyncIterator<GlobalRequest>,
): Promise<Extract<GlobalRequest, { type: 'tcpip-forward' }>> {
  const next = await reader.next();
  if (next.done === true) throw new Error('the connection ended');
  if (next.value.type !== 'tcpip-forward') {
    throw new Error(`got ${next.value.type}`);
  }
  return next.value;
}

/** A session whose command the server accepted, and the client's side of its channel. */
async function runningCommand(
  rig: Rig,
): Promise<{ session: ServerSession; theirs: ssh2.ClientChannel }> {
  const opened = Promise.withResolvers<ssh2.ClientChannel>();
  rig.client.exec('command', (error, channel) => {
    if (error) opened.reject(error);
    else opened.resolve(channel);
  });
  const channel = await rig.nextChannel();
  if (channel.type !== 'session') throw new Error(`got ${channel.type}`);
  const session = channel.accept();
  for await (const request of session.requests()) {
    if (request.type !== 'exec') throw new Error(`got ${request.type}`);
    request.accept();
    break;
  }
  return { session, theirs: await opened.promise };
}

interface Output {
  readonly output: Writable;
  readonly theirs: ssh2.ClientChannel;
  /** The session of stdout and stderr; none for the stream of a channel. */
  readonly session: ServerSession | undefined;
}

interface OutputRow {
  readonly output: string;
  readonly calls: readonly string[];
  readonly open: (rig: Rig) => Promise<Output>;
}

interface StreamRow extends OutputRow {
  readonly open: (rig: Rig) => Promise<Output & { readonly output: Duplex }>;
}

const streams: readonly StreamRow[] = [
  {
    output: 'an accepted direct-tcpip channel',
    calls: ['waiting', 'buffered', 'end'],
    async open(rig) {
      const opened = Promise.withResolvers<ssh2.ClientChannel>();
      rig.client.forwardOut('127.0.0.1', 1, '127.0.0.1', 2, (error, theirs) => {
        if (error) opened.reject(error);
        else opened.resolve(theirs);
      });
      const channel = await rig.nextChannel();
      if (channel.type !== 'direct-tcpip') {
        throw new Error(`got ${channel.type}`);
      }
      return {
        output: channel.accept(),
        theirs: await opened.promise,
        session: undefined,
      };
    },
  },
  {
    output: 'a channel of forward()',
    calls: ['waiting', 'buffered', 'end'],
    async open(rig) {
      const listening = listenOnAnyPort(rig.client);
      for await (const request of rig.conn.requests()) {
        if (request.type !== 'tcpip-forward') {
          throw new Error(`got ${request.type}`);
        }
        request.accept(4242);
        break;
      }
      const port = await listening;
      const opened = Promise.withResolvers<ssh2.ClientChannel>();
      rig.client.once('tcp connection', (_details, accept) => {
        opened.resolve(accept());
      });
      const output = await rig.conn.forward(
        'tcp',
        `127.0.0.1:${port}`,
        '127.0.0.1:50000',
      );
      return { output, theirs: await opened.promise, session: undefined };
    },
  },
];

const outputs: readonly OutputRow[] = [
  {
    output: 'session.stdout',
    calls: ['waiting', 'buffered', 'end', 'exit'],
    async open(rig) {
      const { session, theirs } = await runningCommand(rig);
      return { output: session.stdout, theirs, session };
    },
  },
  {
    output: 'session.stderr',
    calls: ['waiting', 'buffered', 'end', 'exit'],
    async open(rig) {
      const { session, theirs } = await runningCommand(rig);
      return { output: session.stderr, theirs, session };
    },
  },
  ...streams,
];

/** Each resolves after the server handled the end of the channel. */
const ends: readonly {
  readonly end: string;
  readonly leave: (rig: Rig, theirs: ssh2.ClientChannel) => Promise<void>;
}[] = [
  {
    end: 'the client closes the connection',
    async leave(rig) {
      rig.client.end();
      await rig.ended();
    },
  },
  {
    end: 'the client resets the connection',
    async leave(rig) {
      rig.socket.resetAndDestroy();
      await rig.ended();
    },
  },
  {
    end: 'the client closes only the channel',
    async leave(_rig, theirs) {
      const closed = once(theirs, 'close');
      theirs.close();
      // ssh2 gives the close, which answers the client's, only to a reader.
      theirs.resume();
      theirs.stderr.resume();
      await closed;
    },
  },
  {
    end: 'close() of the server ends the connection',
    leave: (rig) => rig.conn.close(),
  },
];

const cases = outputs.flatMap((output) =>
  ends.map((end) => ({ ...output, ...end })),
);

/** Records each call as it settles: one that never settles is absent, and does not hang the test. */
function record(settled: { call: string; error: string | undefined }[]) {
  return (call: string) => (error?: Error | null) => {
    settled.push({ call, error: error?.message });
  };
}

void test.each(cases, ({ output: name, calls, open, end, leave }) =>
  test(`when ${end}, a write to ${name} that waits for window fails, once, as do the write after it, the callback of end() and exit(), and a write that the channel took does not fail`, async () => {
    // Arrange
    await using rig = await connected();
    const { output, theirs, session } = await open(rig);
    const settled: { call: string; error: string | undefined }[] = [];
    const settle = record(settled);
    await new Promise<void>((resolve) => {
      output.write('ping', (error) => {
        settle('taken')(error);
        resolve();
      });
    });
    output.write(Buffer.alloc(moreThanTheWindow), settle('waiting'));
    output.write('ping', settle('buffered'));
    output.end(settle('end'));
    session?.exit(0).then(() => settle('exit')(), settle('exit'));

    // Act
    await leave(rig, theirs);
    await nextMacrotask();

    // Assert
    assert.deepEqual(settled, [
      { call: 'taken', error: undefined },
      ...calls.map((call) => ({ call, error: channelClosed })),
    ]);
  }),
);

void test.each(cases, ({ output: name, open, end, leave }) =>
  test(`after ${end}, a write to ${name} fails, and leaves no unhandled rejection`, async () => {
    // Arrange
    await using rig = await connected();
    const { output, theirs } = await open(rig);
    const settled: { call: string; error: string | undefined }[] = [];
    const unhandled: unknown[] = [];
    const collect = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', collect);
    try {
      await leave(rig, theirs);
      await nextMacrotask();

      // Act
      output.write('ping', record(settled)('late'));
      // Node reports an unhandled rejection before the next turn.
      await nextMacrotask();

      // Assert
      assert.deepEqual(settled, [{ call: 'late', error: channelClosed }]);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', collect);
    }
  }),
);

void test.each(outputs, ({ output: name, open }) =>
  test(`a write to ${name} that the server makes in its own close listener of the socket fails`, async () => {
    // Arrange
    await using rig = await connected();
    const { output } = await open(rig);
    const settled: { call: string; error: string | undefined }[] = [];
    rig.transport.once('close', () => {
      output.write('ping', record(settled)('late'));
    });

    // Act
    rig.client.end();
    await rig.ended();
    await nextMacrotask();

    // Assert
    assert.deepEqual(settled, [{ call: 'late', error: channelClosed }]);
  }),
);

void test.each(outputs, ({ output: name, open }) =>
  test(`a write to ${name} that waits for window goes on waiting while the client stays and does not read, and ends when the client reads all of it`, async () => {
    // Arrange
    await using rig = await connected();
    const { output, theirs, session } = await open(rig);
    const order: string[] = [];
    const settled: { call: string; error: string | undefined }[] = [];
    output.write(Buffer.alloc(moreThanTheWindow), (error) => {
      order.push('the write ends');
      record(settled)('waiting')(error);
    });
    output.end();
    const exited = session?.exit(0);
    // The refusal of a second channel is a round trip after the write.
    const refused = Promise.withResolvers<Error | undefined>();
    rig.client.forwardOut('127.0.0.1', 1, '127.0.0.1', 2, (error) => {
      refused.resolve(error);
    });
    (await rig.nextChannel()).reject();
    assert.ok(await refused.promise);

    // Act
    order.push('the client reads');
    const [stdout, stderr] = await Promise.all([
      buffer(theirs),
      buffer(theirs.stderr),
    ]);

    // Assert
    await exited;
    assert.deepEqual(order, ['the client reads', 'the write ends']);
    assert.deepEqual(settled, [{ call: 'waiting', error: undefined }]);
    assert.equal(stdout.length + stderr.length, moreThanTheWindow);
  }),
);

void test.each(ends, ({ end, leave }) =>
  test(`exit() resolves after ${end}, when no output was left to take: no one is there to get the status`, async () => {
    // Arrange
    await using rig = await connected();
    const { session, theirs } = await runningCommand(rig);
    const settled: { call: string; error: string | undefined }[] = [];
    const settle = record(settled);
    await leave(rig, theirs);

    // Act
    session.exit(0).then(() => settle('exit')(), settle('exit'));
    await nextMacrotask();

    // Assert
    assert.deepEqual(settled, [{ call: 'exit', error: undefined }]);
  }),
);

void test.each(
  [
    { name: 'stdout', output: (session: ServerSession) => session.stdout },
    { name: 'stderr', output: (session: ServerSession) => session.stderr },
  ],
  ({ name, output }) =>
    test(`a ${name} that the server destroys with an error while a write waits rejects exit() with that error and leaves no unhandled rejection, and the client gets the close of the channel with no exit status`, async () => {
      // Arrange
      await using rig = await connected();
      const { session, theirs } = await runningCommand(rig);
      const failure = 'the source of the output failed';
      const settled: { call: string; error: string | undefined }[] = [];
      const settle = record(settled);
      const unhandled: unknown[] = [];
      const collect = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', collect);
      try {
        output(session).write(
          Buffer.alloc(moreThanTheWindow),
          settle('waiting'),
        );

        // Act
        output(session).destroy(new Error(failure));
        assert.deepEqual(settled, [], 'a callback ran inside destroy()');
        session.exit(0).then(() => settle('exit')(), settle('exit'));
        await nextMacrotask();

        // Assert
        assert.deepEqual(settled, [
          { call: 'waiting', error: failure },
          { call: 'exit', error: failure },
        ]);
        assert.deepEqual(unhandled, []);
        const exits: unknown[] = [];
        theirs.on('exit', (status: unknown) => {
          exits.push(status);
        });
        const closed = once(theirs, 'close');
        theirs.resume();
        theirs.stderr.resume();
        await closed;
        assert.deepEqual(exits, []);
      } finally {
        process.off('unhandledRejection', collect);
      }
    }),
);

void test('destroy() of a stdout with a write that waits fails that write with ERR_STREAM_DESTROYED', async () => {
  // Arrange
  await using rig = await connected();
  const { session } = await runningCommand(rig);
  const failed: unknown[] = [];
  session.stdout.write(Buffer.alloc(moreThanTheWindow), (error) => {
    failed.push(error && Reflect.get(error, 'code'));
  });

  // Act
  session.stdout.destroy();
  await nextMacrotask();

  // Assert
  assert.deepEqual(failed, ['ERR_STREAM_DESTROYED']);
});

const unreadCases = streams.flatMap((stream) =>
  ends.map((end) => ({ ...stream, ...end })),
);

/** The stream of a channel that holds data which the server did not read. */
async function unread(
  rig: Rig,
  open: StreamRow['open'],
): Promise<{ output: Duplex; theirs: ssh2.ClientChannel }> {
  const { output, theirs } = await open(rig);
  const readable = once(output, 'readable');
  theirs.write('five.');
  await readable;
  return { output, theirs };
}

void test.each(unreadCases, ({ output: name, open, end, leave }) =>
  test(`when ${end}, a write to ${name} that waits for window fails also while the stream holds data that the server did not read`, async () => {
    // Arrange
    await using rig = await connected();
    const { output, theirs } = await unread(rig, open);
    const settled: { call: string; error: string | undefined }[] = [];
    output.write(Buffer.alloc(moreThanTheWindow), record(settled)('waiting'));

    // Act
    await leave(rig, theirs);
    await nextMacrotask();

    // Assert
    assert.deepEqual(settled, [{ call: 'waiting', error: channelClosed }]);
    assert.equal(output.destroyed, true);
  }),
);

void test.each(unreadCases, ({ output: name, open, end, leave }) =>
  test(`after ${end}, ${name} still gives the data that the server did not read, and a write before that read fails`, async () => {
    // Arrange
    await using rig = await connected();
    const read = await unread(rig, open);
    await using other = await connected();
    const written = await unread(other, open);
    const settled: { call: string; error: string | undefined }[] = [];
    await leave(rig, read.theirs);
    await leave(other, written.theirs);
    await nextMacrotask();

    // Act
    written.output.write('ping', record(settled)('late'));
    const data = await buffer(read.output);

    // Assert
    assert.equal(data.toString(), 'five.');
    assert.deepEqual(settled, [{ call: 'late', error: channelClosed }]);
  }),
);

void test('when the client closes the connection, a write that waits for window fails also while more unread data waits than the stream holds', async () => {
  // Arrange
  await using rig = await connected();
  const opened = Promise.withResolvers<ssh2.ClientChannel>();
  rig.client.forwardOut('127.0.0.1', 1, '127.0.0.1', 2, (error, channel) => {
    if (error) opened.reject(error);
    else opened.resolve(channel);
  });
  const incoming = await rig.nextChannel();
  if (incoming.type !== 'direct-tcpip') throw new Error(`got ${incoming.type}`);
  const output = incoming.accept();
  const settled: { call: string; error: string | undefined }[] = [];
  output.write(Buffer.alloc(moreThanTheWindow), record(settled)('waiting'));
  (await opened.promise).write(Buffer.alloc(1_000_000));

  // Act
  rig.client.end();
  await rig.ended();
  await nextMacrotask();

  // Assert
  assert.deepEqual(settled, [{ call: 'waiting', error: channelClosed }]);
});

void test.each(streams, ({ output: name, open }) =>
  test(`after the client closes only the channel, a write to ${name} fails also while more unread data waits than the stream holds`, async () => {
    // Arrange
    await using rig = await connected();
    const { output, theirs } = await open(rig);
    const settled: { call: string; error: string | undefined }[] = [];
    // Less than the window, so all of it goes out before the close.
    theirs.write(Buffer.alloc(1_000_000));
    const closed = once(theirs, 'close');
    theirs.close();
    theirs.resume();
    // The server answers the close after it took the data.
    await closed;

    // Act
    output.write('ping', record(settled)('late'));
    await nextMacrotask();

    // Assert
    assert.deepEqual(settled, [{ call: 'late', error: channelClosed }]);
  }),
);

void test.each(streams, ({ output: name, open }) =>
  test(`when the client closes only the channel, a write to ${name} that waits for window and the write after it both fail while more unread data waits than the stream holds`, async () => {
    // Arrange
    await using rig = await connected();
    const { output, theirs } = await open(rig);
    const failed: unknown[] = [];
    // Less than the window, so all of it goes out before the close.
    theirs.write(Buffer.alloc(1_000_000));
    output.write(Buffer.alloc(moreThanTheWindow), (error) => {
      failed.push(error?.message);
    });
    const closed = once(theirs, 'close');
    theirs.close();
    theirs.resume();
    // The server answers the close after it took the data.
    await closed;

    // Act
    output.write('ping', (error) => {
      failed.push(error && Reflect.get(error, 'code'));
    });
    await nextMacrotask();

    // Assert
    assert.deepEqual(failed, [channelClosed, 'ERR_STREAM_DESTROYED']);
  }),
);

void test('stdout still takes writes after the server ended stderr, and exit() then sends the status', async () => {
  // Arrange
  await using rig = await connected();
  const { session, theirs } = await runningCommand(rig);
  const statuses: unknown[] = [];
  theirs.on('exit', (status: unknown) => {
    statuses.push(status);
  });
  const taken = Promise.withResolvers<Error | null | undefined>();
  session.stderr.end('the last error');
  await once(session.stderr, 'finish');

  // Act
  session.stdout.write('the output', taken.resolve);
  const [stdout, stderr] = await Promise.all([
    buffer(theirs),
    buffer(theirs.stderr),
    session.exit(3),
  ]);

  // Assert
  assert.equal((await taken.promise) ?? undefined, undefined);
  assert.equal(stdout.toString(), 'the output');
  assert.equal(stderr.toString(), 'the last error');
  assert.deepEqual(statuses, [3]);
});

void test('a channel that the server accepts after the connection ended gives its reader the end', async () => {
  // Arrange
  await using rig = await connected();
  rig.client.forwardOut('127.0.0.1', 1, '127.0.0.1', 2, () => {});
  const incoming = await rig.nextChannel();
  if (incoming.type !== 'direct-tcpip') throw new Error(`got ${incoming.type}`);
  rig.client.end();
  await rig.ended();
  const lengths: number[] = [];

  // Act
  void buffer(incoming.accept()).then(({ length }) => lengths.push(length));
  await nextMacrotask();

  // Assert
  assert.deepEqual(lengths, [0]);
});

void test('a write to a channel that the server accepts after the connection ended fails', async () => {
  // Arrange
  await using rig = await connected();
  rig.client.forwardOut('127.0.0.1', 1, '127.0.0.1', 2, () => {});
  const incoming = await rig.nextChannel();
  if (incoming.type !== 'direct-tcpip') throw new Error(`got ${incoming.type}`);
  rig.client.end();
  await rig.ended();
  const settled: { call: string; error: string | undefined }[] = [];

  // Act
  incoming.accept().write('ping', record(settled)('late'));
  await nextMacrotask();

  // Assert
  assert.deepEqual(settled, [{ call: 'late', error: channelClosed }]);
});

void test('stdin gives all the data that the client sent before it closed the channel, and then ends', async () => {
  // Arrange
  await using rig = await connected();
  const { session, theirs } = await runningCommand(rig);
  // Less than the window, and more than the buffer of stdin holds.
  const sent = Buffer.alloc(1_000_000, 'the input of the command ');

  // Act
  theirs.write(sent);
  theirs.close();
  await session.exit(0);

  // Assert
  const stdin = await buffer(session.stdin);
  assert.equal(stdin.length, sent.length);
  assert.ok(stdin.equals(sent));
});

void test('stdin ends, and exit() rejects, when the client leaves a session in which it ran no command', async () => {
  // Arrange
  await using rig = await connected();
  rig.client.exec('command', () => {});
  const channel = await rig.nextChannel();
  if (channel.type !== 'session') throw new Error(`got ${channel.type}`);
  const session = channel.accept();
  for await (const request of session.requests()) {
    if (request.type !== 'exec') throw new Error(`got ${request.type}`);
    request.reject();
    break;
  }

  // Act
  rig.client.end();
  const stdin = await buffer(session.stdin);

  // Assert
  assert.equal(stdin.length, 0);
  await assert.rejects(session.exit(0), {
    message:
      'ssh: exit() needs an exec or shell request that the server accepted',
  });
});

void test('a loop over requests() that ends refuses each forward that still waits for it, and each later one', async () => {
  // Arrange
  await using rig = await connected();
  const requests = rig.conn.requests()[Symbol.asyncIterator]();
  const taken = listenOnAnyPort(rig.client);
  const waiting = [listenOnAnyPort(rig.client), listenOnAnyPort(rig.client)];
  rig.client.exec('after the forwards', () => {});
  const listen = await nextListen(requests);
  await rig.nextChannel();

  // Act
  listen.accept(4242);
  await requests.return?.();
  const later = listenOnAnyPort(rig.client);

  // Assert
  assert.equal(await taken, 4242);
  for (const refused of [...waiting, later]) {
    await assert.rejects(refused, /Unable to bind/);
  }
});

void test('a reader of requests() that ends before it took a request refuses the forward that waits, and each later one', async () => {
  // Arrange
  await using rig = await connected();
  const waiting = listenOnAnyPort(rig.client);
  rig.client.exec('after the forward', () => {});
  await rig.nextChannel();
  const requests = rig.conn.requests()[Symbol.asyncIterator]();

  // Act
  await requests.return?.();
  const later = listenOnAnyPort(rig.client);

  // Assert
  await assert.rejects(waiting, /Unable to bind/);
  await assert.rejects(later, /Unable to bind/);
});

void test('a tcpip-forward that the loop took waits for its answer after the loop went on and after it ended', async () => {
  // Arrange
  await using rig = await connected();
  const requests = rig.conn.requests()[Symbol.asyncIterator]();
  const first = listenOnAnyPort(rig.client);
  const second = listenOnAnyPort(rig.client);

  // Act
  const early = await nextListen(requests);
  const late = await nextListen(requests);
  await requests.return?.();
  early.accept(4242);
  late.accept(4243);

  // Assert
  assert.deepEqual(await Promise.all([first, second]), [4242, 4243]);
});

void test('requests() gives a slow loop each forward that came before the client left, and then ends', async () => {
  // Arrange
  await using rig = await connected();
  const requests = rig.conn.requests()[Symbol.asyncIterator]();
  rig.client.forwardIn('127.0.0.1', 8080, () => {});
  rig.client.exec('after the forward', () => {});
  await rig.nextChannel();

  // Act
  rig.client.destroy();
  await rig.ended();
  const listen = await nextListen(requests);
  const last = await requests.next();

  // Assert
  assert.equal(listen.address, '127.0.0.1:8080');
  assert.equal(last.done, true);
});

void test('a loop over requests() that waits for a request ends when the client leaves', async () => {
  // Arrange
  await using rig = await connected();
  const waiting = rig.conn.requests()[Symbol.asyncIterator]().next();

  // Act
  rig.client.destroy();

  // Assert
  assert.equal((await waiting).done, true);
});

void test('globalRequest gets the user, the name and the data of a request of a vendor, and the data that it returns reaches the client', async () => {
  // Arrange
  const calls: { user: string; name: string; payload: string }[] = [];
  await using rig = await connected({
    globalRequest: (user, name, payload) => {
      calls.push({ user, name, payload: Buffer.from(payload).toString() });
      return new TextEncoder().encode('pong');
    },
  });
  const answer = nextAnswer(rig.client);

  // Act
  sendGlobalRequest(rig.client, 'ask@example.com', true, Buffer.from('ping'));

  // Assert
  assert.equal(await answer, 'pong');
  assert.deepEqual(calls, [
    { user: 'test', name: 'ask@example.com', payload: 'ping' },
  ]);
});

void test('an empty result of globalRequest is a success with no data', async () => {
  // Arrange
  await using rig = await connected({ globalRequest: () => new Uint8Array() });
  const answer = nextAnswer(rig.client);

  // Act
  sendGlobalRequest(rig.client, 'ask@example.com', true, Buffer.alloc(0));

  // Assert
  assert.equal(await answer, '');
});

void test.each<{ how: string; refuse: () => Promise<Uint8Array> }>(
  [
    {
      how: 'throws',
      refuse: () => {
        throw new Error('unknown name');
      },
    },
    {
      how: 'gives a promise that rejects',
      refuse: () => Promise.reject(new Error('unknown name')),
    },
  ],
  ({ how, refuse }) =>
    test(`a request for which globalRequest ${how} is refused, and the next one gets its own answer`, async () => {
      // Arrange
      await using rig = await connected({
        globalRequest: (_user, name) =>
          name === 'ask@example.com' ? Buffer.from('pong') : refuse(),
      });
      const refused = nextAnswer(rig.client);
      const answered = nextAnswer(rig.client);

      // Act
      sendGlobalRequest(rig.client, 'no@example.com', true, Buffer.alloc(0));
      sendGlobalRequest(rig.client, 'ask@example.com', true, Buffer.alloc(0));

      // Assert
      assert.equal(await refused, 'refused');
      assert.equal(await answered, 'pong');
    }),
);

void test('without globalRequest, a request of a vendor is refused while nothing reads requests(), and requests() gives only the forward behind it', async () => {
  // Arrange
  await using rig = await connected();
  const answer = nextAnswer(rig.client);
  sendGlobalRequest(rig.client, 'ask@example.com', true, Buffer.alloc(0));
  const listening = listenOnAnyPort(rig.client);

  // Act
  const refused = await answer;
  const listen = await nextListen(rig.conn.requests()[Symbol.asyncIterator]());
  listen.accept(4242);

  // Assert
  assert.equal(refused, 'refused');
  assert.equal(await listening, 4242);
});

void test.each<{ how: string; end: () => Uint8Array }>(
  [
    { how: 'returns', end: () => Buffer.from('dropped') },
    {
      how: 'throws',
      end: () => {
        throw new Error('dropped');
      },
    },
  ],
  ({ how, end }) =>
    test(`globalRequest runs for a request that wants no reply, and nothing is sent when it ${how}: the next request gets its own answer`, async () => {
      // Arrange
      const names: string[] = [];
      await using rig = await connected({
        globalRequest: (_user, name) => {
          names.push(name);
          return name === 'tell@example.com' ? end() : Buffer.from('pong');
        },
      });
      const answer = nextAnswer(rig.client);

      // Act
      sendGlobalRequest(rig.client, 'tell@example.com', false, Buffer.alloc(0));
      sendGlobalRequest(rig.client, 'ask@example.com', true, Buffer.alloc(0));

      // Assert
      assert.equal(await answer, 'pong');
      assert.deepEqual(names, ['tell@example.com', 'ask@example.com']);
    }),
);

void test('one call of globalRequest runs at a time, in the order of the requests', async () => {
  // Arrange
  const gate = new Latch();
  const steps: string[] = [];
  await using rig = await connected({
    globalRequest: async (_user, name) => {
      steps.push(`${name} starts`);
      await gate.wait();
      steps.push(`${name} ends`);
      return Buffer.from(name);
    },
  });
  const answers = ['a', 'b', 'c'].map((name) => {
    const answer = nextAnswer(rig.client);
    sendGlobalRequest(rig.client, name, true, Buffer.alloc(0));
    return answer;
  });
  rig.client.exec('after the requests', () => {});
  await rig.nextChannel();

  // Act
  const whileTheFirstRuns = [...steps];
  gate.open();

  // Assert
  assert.deepEqual(await Promise.all(answers), ['a', 'b', 'c']);
  assert.deepEqual(whileTheFirstRuns, ['a starts']);
  assert.deepEqual(steps, [
    'a starts',
    'a ends',
    'b starts',
    'b ends',
    'c starts',
    'c ends',
  ]);
});

void test('a request that comes while 16 calls of globalRequest have no result is refused, and one that comes after their results is not', async () => {
  // Arrange
  const gate = new Latch();
  await using rig = await connected({
    globalRequest: async (_user, name) => {
      await gate.wait();
      return Buffer.from(name);
    },
  });
  const ask = (name: string): Promise<string> => {
    const answer = nextAnswer(rig.client);
    sendGlobalRequest(rig.client, name, true, Buffer.alloc(0));
    return answer;
  };
  const names = Array.from({ length: 17 }, (_, i) => `ask-${i}@example.com`);
  const answers = names.map(ask);
  rig.client.exec('after the requests', () => {});
  await rig.nextChannel();

  // Act
  gate.open();
  const first = await Promise.all(answers);
  const later = await ask('later@example.com');

  // Assert
  assert.deepEqual(first, [...names.slice(0, 16), 'refused']);
  assert.equal(later, 'later@example.com');
});

void test('a globalRequest that returns its data without a promise gets each request of a burst of more than 16, and each answer reaches the client in order', async () => {
  // Arrange
  const calls: string[] = [];
  await using rig = await connected({
    globalRequest: (_user, name) => {
      calls.push(name);
      return Buffer.from(name);
    },
  });
  const tells = Array.from({ length: 17 }, (_, i) => `tell-${i}@example.com`);
  const asks = Array.from({ length: 100 }, (_, i) => `ask-${i}@example.com`);

  // Act
  for (const name of tells) {
    sendGlobalRequest(rig.client, name, false, Buffer.alloc(0));
  }
  const answers = asks.map((name) => {
    const answer = nextAnswer(rig.client);
    sendGlobalRequest(rig.client, name, true, Buffer.alloc(0));
    return answer;
  });

  // Assert
  assert.deepEqual(await Promise.all(answers), asks);
  assert.deepEqual(calls, [...tells, ...asks]);
});

void test('a forward that is accepted while globalRequest still works on an earlier request gets its answer after that one', async () => {
  // Arrange
  const gate = new Latch();
  await using rig = await connected({
    globalRequest: async () => {
      await gate.wait();
      return Buffer.from('pong');
    },
  });
  const answers: unknown[] = [];
  const asked = nextAnswer(rig.client).then((data) => answers.push(data));
  sendGlobalRequest(rig.client, 'ask@example.com', true, Buffer.alloc(0));
  const listening = listenOnAnyPort(rig.client).then((port) =>
    answers.push(port),
  );
  const listen = await nextListen(rig.conn.requests()[Symbol.asyncIterator]());

  // Act
  listen.accept(4242);
  gate.open();
  await Promise.all([asked, listening]);

  // Assert
  assert.deepEqual(answers, ['pong', 4242]);
});

void test('while globalRequest works on a request that wants no reply, a forward and a keepalive get their answers', async () => {
  // Arrange
  const gate = new Latch();
  await using rig = await connected({
    globalRequest: async () => {
      await gate.wait();
      return new Uint8Array();
    },
  });
  sendGlobalRequest(rig.client, 'tell@example.com', false, Buffer.alloc(0));
  const listening = listenOnAnyPort(rig.client);
  const keepalive = nextAnswer(rig.client);
  sendGlobalRequest(rig.client, 'keepalive@openssh.com', true, Buffer.alloc(0));

  // Act
  const listen = await nextListen(rig.conn.requests()[Symbol.asyncIterator]());
  listen.accept(4242);

  // Assert
  assert.equal(await listening, 4242);
  assert.equal(await keepalive, 'refused');
  gate.open();
});

void test.each<{ how: string; end: () => Uint8Array }>(
  [
    { how: 'returns', end: () => new Uint8Array() },
    {
      how: 'throws',
      end: () => {
        throw new Error('too late');
      },
    },
  ],
  ({ how, end }) =>
    test(`a globalRequest that ${how} after the client left causes no error, and the calls that waited behind it still run`, async () => {
      // Arrange
      const gate = new Latch();
      const lastCall = Promise.withResolvers<string>();
      await using rig = await connected({
        globalRequest: async (_user, name) => {
          if (name === 'last@example.com') lastCall.resolve(name);
          await gate.wait();
          return end();
        },
      });
      sendGlobalRequest(rig.client, 'first@example.com', true, Buffer.alloc(0));
      sendGlobalRequest(rig.client, 'last@example.com', true, Buffer.alloc(0));
      rig.client.exec('after the requests', () => {});
      await rig.nextChannel();
      rig.client.destroy();
      await rig.ended();

      // Act
      gate.open();
      const called = await lastCall.promise;
      await nextMacrotask();

      // Assert
      assert.equal(called, 'last@example.com');
    }),
);

void test.each(
  [
    { name: 'keepalive@openssh.com' },
    { name: 'keepalive@jcraft.com' },
    { name: 'keep-alive@bitvise.com' },
    // Only a server sends it.
    { name: 'hostkeys-00@openssh.com' },
  ],
  ({ name }) =>
    test(`${name} is refused, and does not reach globalRequest`, async () => {
      // Arrange
      const names: string[] = [];
      await using rig = await connected({
        globalRequest: (_user, called) => {
          names.push(called);
          return Buffer.from('pong');
        },
      });
      const answer = nextAnswer(rig.client);
      const after = nextAnswer(rig.client);

      // Act
      sendGlobalRequest(rig.client, name, true, Buffer.alloc(0));
      sendGlobalRequest(rig.client, 'after@example.com', true, Buffer.alloc(0));

      // Assert
      assert.equal(await answer, 'refused');
      assert.equal(await after, 'pong');
      assert.deepEqual(names, ['after@example.com']);
    }),
);

void test.each(
  [
    { name: 'keepalive-count@example.com' },
    { name: 'no-keepalive@example.com' },
  ],
  ({ name }) =>
    test(`${name}, which is no keepalive, reaches globalRequest`, async () => {
      // Arrange
      await using rig = await connected({
        globalRequest: (_user, called) => Buffer.from(called),
      });
      const answer = nextAnswer(rig.client);

      // Act
      sendGlobalRequest(rig.client, name, true, Buffer.alloc(0));

      // Assert
      assert.equal(await answer, name);
    }),
);

void test('a flood of keepalives while globalRequest works: each one is answered, and none takes one of the 16 places', async () => {
  // Arrange
  const gate = new Latch();
  const seen: string[] = [];
  await using rig = await connected({
    globalRequest: async (_user, name) => {
      seen.push(name);
      await gate.wait();
      return new Uint8Array();
    },
  });
  const names = Array.from({ length: 16 }, (_, i) => `tell-${i}@example.com`);
  const answers: Promise<string>[] = [];

  // Act
  for (const name of names.slice(0, 15)) {
    sendGlobalRequest(rig.client, name, false, Buffer.alloc(0));
  }
  for (let i = 0; i < 1000; i++) {
    answers.push(nextAnswer(rig.client));
    sendGlobalRequest(
      rig.client,
      'keepalive@openssh.com',
      true,
      Buffer.alloc(0),
    );
  }
  sendGlobalRequest(rig.client, 'tell-15@example.com', true, Buffer.alloc(0));
  const last = nextAnswer(rig.client);
  const answered = await Promise.all(answers);
  gate.open();

  // Assert
  assert.deepEqual(new Set(answered), new Set(['refused']));
  assert.equal(await last, '');
  assert.deepEqual(seen, names);
});

void test('a request before the login is refused: globalRequest does not get one of a vendor, and requests() does not give a forward', async () => {
  // Arrange
  const names: string[] = [];
  const early = Promise.withResolvers<PromiseSettledResult<unknown>[]>();

  // Act
  await using rig = await connected(
    {
      globalRequest: (_user, name) => {
        names.push(name);
        return new Uint8Array();
      },
    },
    (client) => {
      const asked = nextAnswer(client);
      sendGlobalRequest(client, 'early@example.com', true, Buffer.alloc(0));
      early.resolve(Promise.allSettled([asked, listenOnAnyPort(client)]));
    },
  );
  const [asked, listened] = await early.promise;
  const after = nextAnswer(rig.client);
  sendGlobalRequest(rig.client, 'after@example.com', true, Buffer.alloc(0));
  rig.client.forwardIn('127.0.0.1', 8080, () => {});
  const listen = await nextListen(rig.conn.requests()[Symbol.asyncIterator]());

  // Assert
  assert.deepEqual(asked, { status: 'fulfilled', value: 'refused' });
  assert.equal(listened?.status, 'rejected');
  assert.equal(await after, '');
  assert.deepEqual(names, ['after@example.com']);
  assert.equal(listen.address, '127.0.0.1:8080');
});

void test('no-more-sessions@openssh.com is accepted, does not reach globalRequest, and refuses each later session', async () => {
  // Arrange
  const names: string[] = [];
  await using rig = await connected({
    globalRequest: (_user, name) => {
      names.push(name);
      return new Uint8Array();
    },
  });
  const answer = nextAnswer(rig.client);

  // Act
  rig.client._protocol.openssh_noMoreSessions(true);
  const accepted = await answer;
  const opened = Promise.withResolvers<Error | undefined>();
  rig.client.exec('command', opened.resolve);

  // Assert
  assert.equal(accepted, '');
  assert.ok(Error.isError(await opened.promise));
  assert.deepEqual(names, []);
});

void test('only the first of two answers to a forward counts, also while both wait behind an earlier forward', async () => {
  // Arrange
  await using rig = await connected();
  const requests = rig.conn.requests()[Symbol.asyncIterator]();
  const first = listenOnAnyPort(rig.client);
  const second = listenOnAnyPort(rig.client);
  const early = await nextListen(requests);
  const late = await nextListen(requests);

  // Act
  late.accept(4243);
  late.reject();
  early.accept(4242);
  early.reject();

  // Assert
  assert.deepEqual(await Promise.all([first, second]), [4242, 4243]);
});

void test('accept(port) of a tcpip-forward whose port the client chose sends no port', async () => {
  // Arrange
  await using rig = await connected();
  const requests = rig.conn.requests()[Symbol.asyncIterator]();
  const answer = nextAnswer(rig.client);
  const anyAddressPort80 = Buffer.from([0, 0, 0, 0, 0, 0, 0, 80]);
  sendGlobalRequest(rig.client, 'tcpip-forward', true, anyAddressPort80);
  const listen = await nextListen(requests);

  // Act
  listen.accept(4242);

  // Assert
  assert.equal(listen.address, ':80');
  assert.equal(await answer, '');
});

void test('accept() of a cancel-tcpip-forward sends a success with no data', async () => {
  // Arrange
  await using rig = await connected();
  const requests = rig.conn.requests()[Symbol.asyncIterator]();
  const answer = nextAnswer(rig.client);
  const anyAddressPort80 = Buffer.from([0, 0, 0, 0, 0, 0, 0, 80]);
  const name = 'cancel-tcpip-forward';
  sendGlobalRequest(rig.client, name, true, anyAddressPort80);
  const next = await requests.next();
  if (next.done === true) throw new Error('the connection ended');
  if (next.value.type !== name) throw new Error(`got ${next.value.type}`);

  // Act
  next.value.accept();

  // Assert
  assert.equal(next.value.address, ':80');
  assert.equal(await answer, '');
});

void test('a client that holds eleven channels at once causes no MaxListenersExceededWarning', async () => {
  // Arrange
  await using rig = await connected();
  const warnings: string[] = [];
  const collect = ({ name }: Error): void => {
    warnings.push(name);
  };
  process.on('warning', collect);
  try {
    // Act
    for (let channel = 0; channel < 11; channel += 1) {
      rig.client.forwardOut('127.0.0.1', 1, '127.0.0.1', 2, () => {});
      const incoming = await rig.nextChannel();
      if (incoming.type !== 'direct-tcpip') {
        throw new Error(`got ${incoming.type}`);
      }
      incoming.accept();
    }
    await nextMacrotask();

    // Assert
    assert.deepEqual(warnings, []);
  } finally {
    process.off('warning', collect);
  }
});
