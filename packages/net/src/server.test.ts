import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, SocketAddress, connect } from 'node:net';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { PipeAddress, PipeEndpoint } from '@zukhruf/pipes';
import { Command } from '@zukhruf/process';

import { type Endpoint, Server, type Serving, TcpEndpoint } from './index.ts';

/** Connects to a serving on TCP and resolves when connected. */
async function client(address: SocketAddress): Promise<Socket> {
  const socket = connect(address.port, address.address);
  await once(socket, 'connect');
  return socket;
}

/** Resolves with what `socket` reads until its end. */
async function readAll(socket: Socket): Promise<string> {
  socket.setEncoding('utf8');
  let text = '';
  for await (const chunk of socket) text += String(chunk);
  return text;
}

/** A server whose handler keeps each socket it got, in order. */
function keeping(): { server: Server; accepted: Socket[] } {
  const accepted: Socket[] = [];
  const server = new Server((socket) => {
    accepted.push(socket);
  });
  return { server, accepted };
}

/** Waits until the serving has accepted `count` sockets. */
async function accepts(accepted: Socket[], count: number): Promise<void> {
  while (accepted.length < count) await setImmediate();
}

test('a TcpEndpoint listens on a free port of 127.0.0.1, and a client connects to its address', async () => {
  const server = new Server((socket) => {
    socket.end('hello');
  });

  await using serving = await server.serve(new TcpEndpoint());

  assert.ok(serving.address instanceof SocketAddress);
  assert.equal(serving.address.address, '127.0.0.1');
  assert.equal(serving.address.family, 'ipv4');
  assert.ok(serving.address.port > 0);
  assert.equal(await readAll(await client(serving.address)), 'hello');
});

test('close destroys each accepted socket and resolves after each has emitted close', async () => {
  const { server, accepted } = keeping();
  const serving = await server.serve(new TcpEndpoint());
  const first = await client(serving.address);
  const second = await client(serving.address);
  await accepts(accepted, 2);

  await serving.close();

  assert.deepEqual(
    accepted.map((socket) => socket.closed),
    [true, true],
  );
  assert.equal(serving.connections, 0);
  first.destroy();
  second.destroy();
});

test('close stops the accepts: a client that connects after it is refused', async () => {
  const serving = await new Server(() => {}).serve(new TcpEndpoint());

  await serving.close();

  const late = connect(serving.address.port, serving.address.address);
  await assert.rejects(once(late, 'connect'), { code: 'ECONNREFUSED' });
});

test('await using closes the serving at the end of the scope', async () => {
  const { server, accepted } = keeping();
  const peers: Socket[] = [];
  {
    await using serving = await server.serve(new TcpEndpoint());
    peers.push(await client(serving.address));
    await accepts(accepted, 1);
  }

  assert.equal(accepted[0]?.closed, true);
  for (const peer of peers) peer.destroy();
});

test('shutdown waits until each accepted socket has closed by itself, and resolves', async (t) => {
  const { server, accepted } = keeping();
  const serving = await server.serve(new TcpEndpoint());
  const peer = await client(serving.address);
  await accepts(accepted, 1);

  let ended = false;
  const shutdown = serving.shutdown(t.signal).then(() => {
    ended = true;
  });
  // A serving with no open socket, whose shutdown starts later, has ended.
  const idle = await server.serve(new TcpEndpoint());
  await idle.shutdown(t.signal);
  // The open socket still carries a byte each way.
  const answer = once(peer, 'data', { signal: t.signal });
  accepted[0]?.once('data', (data) => {
    accepted[0]?.write(data);
  });
  peer.write('x');
  await answer;
  const endedBefore = ended;
  peer.destroy();
  await shutdown;

  assert.equal(endedBefore, false);
  assert.equal(accepted[0]?.closed, true);
});

test('at the abort of its signal, shutdown destroys each socket still open and rejects with the reason', async () => {
  const { server, accepted } = keeping();
  const serving = await server.serve(new TcpEndpoint());
  const peer = await client(serving.address);
  await accepts(accepted, 1);
  const controller = new AbortController();
  const reason = new Error('the grace ended');

  const shutdown = serving.shutdown(controller.signal);
  controller.abort(reason);

  await assert.rejects(shutdown, reason);
  assert.equal(accepted[0]?.closed, true);
  peer.destroy();
});

test('a shutdown with no open socket resolves although its signal has aborted, as Go Shutdown returns nil when nothing is active', async () => {
  const serving = await new Server(() => {}).serve(new TcpEndpoint());

  await serving.shutdown(AbortSignal.abort(new Error('already over')));

  const late = connect(serving.address.port, serving.address.address);
  await assert.rejects(once(late, 'connect'), { code: 'ECONNREFUSED' });
});

test('a close during a shutdown is its abort: it destroys the sockets, and the shutdown resolves', async (t) => {
  const { server, accepted } = keeping();
  const serving = await server.serve(new TcpEndpoint());
  const peer = await client(serving.address);
  await accepts(accepted, 1);

  const shutdown = serving.shutdown(t.signal);
  await serving.close();

  await shutdown;
  assert.equal(accepted[0]?.closed, true);
  peer.destroy();
});

void test.each(
  [
    {
      first: 'close',
      second: (serving: Serving<SocketAddress>) => serving.close(),
    },
    {
      first: 'shutdown',
      second: (serving: Serving<SocketAddress>) =>
        serving.shutdown(AbortSignal.abort(new Error('second'))),
    },
  ],
  ({ first: name, second }) =>
    test(`a ${name} after an aborted shutdown waits for the same end and resolves`, async () => {
      const { server, accepted } = keeping();
      const serving = await server.serve(new TcpEndpoint());
      const peer = await client(serving.address);
      await accepts(accepted, 1);
      const reason = new Error('first');
      const first = serving.shutdown(AbortSignal.abort(reason));

      await second(serving);

      assert.equal(accepted[0]?.closed, true);
      await assert.rejects(first, reason);
      peer.destroy();
    }),
);

test('connections counts the accepted sockets that are open now', async () => {
  const { server, accepted } = keeping();
  await using serving = await server.serve(new TcpEndpoint());
  const first = await client(serving.address);
  const second = await client(serving.address);
  await accepts(accepted, 2);
  const two = serving.connections;
  const [firstAccepted] = accepted;
  assert.ok(firstAccepted);
  const closed = once(firstAccepted, 'close');

  first.destroy();
  await closed;

  assert.deepEqual([two, serving.connections], [2, 1]);
  second.destroy();
});

test('a reset of the peer does not end the process, and the serving closes the socket', async () => {
  const { server, accepted } = keeping();
  await using serving = await server.serve(new TcpEndpoint());
  const peer = await client(serving.address);
  await accepts(accepted, 1);
  const closed = new Promise<boolean>((resolve) => {
    accepted[0]?.once('close', resolve);
  });

  peer.resetAndDestroy();

  assert.equal(await closed, true, 'the socket closed with an error');
  assert.equal(serving.connections, 0);
});

void test.each(
  [
    { options: { allowHalfOpen: true }, answer: 'after your end' },
    { options: { allowHalfOpen: false }, answer: '' },
    { options: undefined, answer: '' },
  ],
  ({ options, answer }) =>
    test(`with the options ${JSON.stringify(options)}, what the handler writes after the client's end reaches the client: ${JSON.stringify(answer)}`, async () => {
      const server = new Server((socket) => {
        socket.resume();
        socket.once('end', () => {
          void setImmediate().then(() => {
            if (socket.writable) socket.end('after your end');
          });
        });
      }, options);
      await using serving = await server.serve(new TcpEndpoint());
      const peer = await client(serving.address);

      peer.end();

      assert.equal(await readAll(peer), answer);
    }),
);

test('a server serves again on the port of a serving that closed', async () => {
  const server = new Server((socket) => {
    socket.end('again');
  });
  const first = await server.serve(new TcpEndpoint());
  const { port } = first.address;
  await first.close();

  await using second = await server.serve(new TcpEndpoint({ port }));

  assert.equal(second.address.port, port);
  assert.equal(await readAll(await client(second.address)), 'again');
});

test('serve rejects with the error of net.Server.listen when the port is in use, and the first serving still answers', async () => {
  const server = new Server((socket) => {
    socket.end('first');
  });
  await using first = await server.serve(new TcpEndpoint());

  await assert.rejects(
    server.serve(new TcpEndpoint({ port: first.address.port })),
    { code: 'EADDRINUSE', port: first.address.port },
  );
  assert.equal(await readAll(await client(first.address)), 'first');
});

test('one server serves two endpoints at once, and the close of one leaves the other open', async () => {
  const { server, accepted } = keeping();
  const first = await server.serve(new TcpEndpoint());
  await using second = await server.serve(new TcpEndpoint());
  const firstPeer = await client(first.address);
  const secondPeer = await client(second.address);
  await accepts(accepted, 2);

  await first.close();

  assert.equal(second.connections, 1);
  assert.equal(
    accepted.filter((socket) => socket.closed).length,
    1,
    'only the socket of the closed serving is closed',
  );
  firstPeer.destroy();
  secondPeer.destroy();
});

test('a PipeEndpoint is an endpoint: its serving has its PipeAddress, and close ends the socket that it accepted', async () => {
  await using directory = await new TemporaryFiles().directory('net-');
  const endpoint: Endpoint<PipeAddress> = new PipeEndpoint(
    join(directory.path, 'net.sock'),
    { prefix: 'net' },
  );
  const { server, accepted } = keeping();
  const serving = await server.serve(endpoint);
  const path: string = serving.address.path;
  const peer = await serving.address.connect();
  await accepts(accepted, 1);
  const peerClosed = once(peer, 'close');

  await serving.close();

  assert.ok(serving.address instanceof PipeAddress);
  assert.equal(path, join(directory.path, 'net.sock'));
  assert.equal(accepted[0]?.closed, true);
  await peerClosed;
});

/** After an async step, as sshd.ts of ssh, starts a child whose stdin and stdout are the socket, and closes this process's handle of it; the child copies what it reads back, and its exit ends the connection. */
async function copyInChild(socket: Socket) {
  await setImmediate();
  const child = await new Command(
    process.execPath,
    ['--eval', 'process.stdin.pipe(process.stdout)'],
    { env: process.env, clock: globalThis },
  ).start({ stdin: socket, stdout: socket, stderr: 'ignore' });
  socket.destroy();
  return child;
}

test('with pauseOnConnect, a child process that gets the socket after an async step reads the first bytes of the client', async () => {
  const children: ReturnType<typeof copyInChild>[] = [];
  const server = new Server(
    (socket) => {
      children.push(copyInChild(socket));
    },
    { pauseOnConnect: true },
  );
  await using serving = await server.serve(new TcpEndpoint());
  try {
    const socket = await client(serving.address);

    socket.end('banner\n');

    assert.equal(await readAll(socket), 'banner\n');
  } finally {
    for (const child of await Promise.all(children)) {
      await child[Symbol.asyncDispose]();
    }
  }
});

test('highWaterMark is the readable and writable high-water mark of each accepted socket', async () => {
  const accepted: Socket[] = [];
  const server = new Server(
    (socket) => {
      accepted.push(socket);
    },
    { highWaterMark: 1 },
  );
  await using serving = await server.serve(new TcpEndpoint());
  const peer = await client(serving.address);

  await accepts(accepted, 1);

  assert.deepEqual(
    [accepted[0]?.readableHighWaterMark, accepted[0]?.writableHighWaterMark],
    [1, 1],
  );
  peer.destroy();
});
