import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { type Socket, connect } from 'node:net';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { Server, TcpEndpoint } from '@zukhruf/net';
import { test } from '@zukhruf/parameterized-test';

import {
  Latency,
  LimitData,
  Proxy,
  ResetPeer,
  Slicer,
  SlowClose,
  StallAfter,
  type Stream,
  type Toxic,
  type ToxicStub,
  Vanish,
} from './index.ts';
import { Received, Recorder, eventually, proxied } from './testing/proxied.ts';

/** Appends `mark` to each chunk of its stream. */
class Mark implements Toxic {
  readonly stream = 'upstream';
  readonly #mark: string;
  constructor(mark: string) {
    this.#mark = mark;
  }
  async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
    for await (const chunk of chunks)
      await stub.write(Buffer.concat([chunk, Buffer.from(this.#mark)]));
  }
}

/** Runs `pipe` of the toxic it wraps, and keeps the signal of each `pipe` that has settled. */
class Watched implements Toxic {
  readonly stream: Stream;
  readonly #toxic: Toxic;
  readonly settled: AbortSignal[] = [];
  constructor(toxic: Toxic) {
    this.stream = toxic.stream;
    this.#toxic = toxic;
  }
  async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
    try {
      await this.#toxic.pipe(chunks, stub);
    } finally {
      this.settled.push(stub.signal);
    }
  }
}

test('with no toxic, the bytes of each side reach the other side', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const atClient = new Received(client);

  client.write('ping');
  server.write('pong');

  await eventually(() => atServer.text === 'ping', 'ping reaches the server');
  await eventually(() => atClient.text === 'pong', 'pong reaches the client');
});

test("a client's end reaches the upstream as an end, and the answer after it reaches the client", async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atClient = new Received(client);
  server.resume();

  client.end();
  await once(server, 'end');
  server.end('after your end');

  await eventually(() => atClient.ended, 'the end reaches the client');
  assert.equal(atClient.text, 'after your end');
});

test('when the connect to the upstream fails, the client sees a close', async () => {
  const refused = await new Server(() => {}).serve(new TcpEndpoint());
  const { address, port } = refused.address;
  await refused.close();
  await using proxy = new Proxy({ host: address, port }, { clock: globalThis });
  await using serving = await new Server(proxy.forward).serve(
    new TcpEndpoint(),
  );
  const client = connect(serving.address.port, serving.address.address);
  const atClient = new Received(client);

  await once(client, 'close');

  assert.equal(atClient.text, '');
});

test('with no toxic, a reset of the upstream reaches the client as ECONNRESET', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atClient = new Received(client);

  server.resetAndDestroy();

  await eventually(() => atClient.closed, 'the client closes');
  assert.equal(atClient.error, 'ECONNRESET');
});

test('with no toxic, an error of the client destroys the socket to the upstream', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);

  client.resetAndDestroy();

  await eventually(() => atServer.closed, 'the server side closes');
});

test('the disposal of the proxy destroys each socket to the upstream', async () => {
  const accepted: Socket[] = [];
  await using upstream = await new Server(
    (socket) => {
      accepted.push(socket);
    },
    {
      allowHalfOpen: true,
    },
  ).serve(new TcpEndpoint());
  await using proxy = new Proxy(
    { host: upstream.address.address, port: upstream.address.port },
    { clock: globalThis },
  );
  await using serving = await new Server(proxy.forward, {
    allowHalfOpen: true,
  }).serve(new TcpEndpoint());
  const clients = [
    connect(serving.address.port, serving.address.address),
    connect(serving.address.port, serving.address.address),
  ];
  for (const client of clients) client.on('error', () => {});
  using _clients = {
    [Symbol.dispose]: () => {
      for (const client of clients) client.destroy();
    },
  };
  await eventually(() => accepted.length === 2, 'the upstream accepts two');
  const atServer = accepted.map((socket) => new Received(socket));

  await proxy[Symbol.asyncDispose]();

  await eventually(
    () => atServer.every((received) => received.ended || received.closed),
    'each server side sees the close',
  );
});

test('the disposal of the proxy aborts the signal of each toxic, so no timer of a toxic stays on the clock', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  server.resume();
  hop.proxy.add(new Latency({ stream: 'upstream', latency: 60_000 }));
  client.write('held');
  await eventually(() => clock.countTimers() === 1, 'latency holds the chunk');

  await hop[Symbol.asyncDispose]();

  await eventually(() => clock.countTimers() === 0, 'the timer stops');
});

void test.each(
  (['upstream', 'downstream'] as const).flatMap(
    (stream): { readonly toxic: Toxic }[] => [
      { toxic: new Vanish({ stream }) },
      { toxic: new StallAfter({ stream, bytes: 1 }) },
      { toxic: new Latency({ stream, latency: 60_000 }) },
      { toxic: new SlowClose({ stream, delay: 60_000 }) },
      { toxic: new ResetPeer({ stream, timeout: 60_000 }) },
      {
        toxic: new Slicer({
          stream,
          averageSize: 1,
          sizeVariation: 0,
          delay: 60_000_000,
        }),
      },
    ],
  ),
  ({ toxic }) =>
    test(`when both sockets of a connection have closed, a ${toxic.constructor.name} that holds its ${toxic.stream} returns, and leaves no abort listener and no timer`, async () => {
      const clock = createClock();
      await using hop = await proxied(clock);
      const { client, server } = await hop.connect();
      const [sender, receiver] =
        toxic.stream === 'upstream' ? [client, server] : [server, client];
      for (const socket of [sender, receiver])
        socket.on('error', () => {}).resume();
      const reached = new Recorder(toxic.stream);
      hop.proxy.add(reached);
      // A Latency reads ahead, so it holds three chunks then.
      const bytewise = { averageSize: 1, sizeVariation: 0, delay: 0 };
      hop.proxy.add(new Slicer({ stream: toxic.stream, ...bytewise }));
      const watched = new Watched(toxic);
      hop.proxy.add(watched);
      sender.end('abc');
      await eventually(
        () => reached.ended,
        'the three chunks and the end arrive',
      );
      await setImmediate();
      assert.deepEqual(watched.settled, [], 'the toxic holds the stream');

      receiver.resetAndDestroy();

      await eventually(() => watched.settled.length > 0, 'pipe returns');
      assert.deepEqual(
        watched.settled.map((signal) => getEventListeners(signal, 'abort')),
        [[]],
      );
      assert.equal(clock.countTimers(), 0);
    }),
);

test('when both sockets of a connection have closed, a toxic behind a Latency gets the end with its signal aborted, and not the chunk that the Latency held', async () => {
  const seen: string[] = [];
  class Watch implements Toxic {
    readonly stream = 'downstream';
    async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
      for await (const chunk of chunks) {
        seen.push(chunk.toString());
        await stub.write(chunk);
      }
      seen.push(`end, aborted:${String(stub.signal.aborted)}`);
    }
  }
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  for (const socket of [client, server]) socket.on('error', () => {}).resume();
  hop.proxy.add(new Latency({ stream: 'downstream', latency: 60_000 }));
  hop.proxy.add(new Watch());
  server.end('held');
  await eventually(() => clock.countTimers() === 1, 'the chunk waits');

  client.resetAndDestroy();

  await eventually(() => seen.length > 0, 'the end reaches the toxic');
  assert.deepEqual(seen, ['end, aborted:true']);
});

void test.each(
  [
    { before: 'the socket that receives', behind: [] },
    {
      before: 'a LimitData that has returned',
      behind: [new LimitData({ stream: 'downstream', bytes: 1 })],
    },
  ],
  ({ before, behind }) =>
    test(`when both sockets of a connection have closed, a write to ${before} rejects, so a toxic that writes in a loop and does not read its signal stops`, async () => {
      const outcomes: string[] = [];
      let writes = 0;
      class WriteOn implements Toxic {
        readonly stream = 'downstream';
        async pipe(_chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
          const chunk = Buffer.alloc(1024 * 1024);
          try {
            // The peer does not read, so a write waits long before the last one. A loop with no end would stop the process if each write resolved.
            for (; writes < 1_000; writes++) await stub.write(chunk);
            outcomes.push('each write resolved');
          } catch (error) {
            outcomes.push(String(error));
            throw error;
          }
        }
      }
      await using hop = await proxied();
      const { client, server } = await hop.connect();
      server.on('error', () => {});
      hop.proxy.add(new WriteOn());
      for (const toxic of behind) hop.proxy.add(toxic);
      await eventually(() => writes > 0, 'the toxic writes');

      client.resetAndDestroy();
      server.resetAndDestroy();

      await eventually(() => outcomes.length > 0, 'pipe settles');
      assert.deepEqual(outcomes, ['Error: the stream has ended or closed']);
    }),
);

test('when both sockets of a connection have closed, a write that waits behind the close of a removed toxic settles', async () => {
  /** Closes at its first chunk, and takes no more until its removal. */
  class CloseAtFirst implements Toxic {
    readonly stream = 'downstream';
    async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
      for await (const _chunk of chunks) {
        stub.close();
        await once(stub.signal, 'abort');
      }
    }
  }
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  for (const socket of [client, server]) socket.on('error', () => {});
  const writer = new Recorder('downstream');
  hop.proxy.add(writer);
  const closer = hop.proxy.add(new CloseAtFirst());
  // It holds the close, so the connection stays open.
  hop.proxy.add(new Vanish({ stream: 'downstream' }));
  server.write('a');
  await eventually(() => writer.text === 'a', 'a reaches the writer');
  server.write('b');
  await eventually(() => writer.text === 'ab', 'the writer writes b');
  closer[Symbol.dispose]();
  await setImmediate();
  assert.equal(writer.ended, false, 'the write of b waits');

  client.resetAndDestroy();
  server.resetAndDestroy();

  await eventually(() => writer.ended, 'the write of b settles');
});

void test.each([{ change: 'added' }, { change: 'removed' }], ({ change }) =>
  test(`a Vanish ${change} in the turn in which the last socket of its connection closes returns`, async () => {
    await using upstream = await new Server((socket) => {
      // A byte came through the proxy, so the proxy has the connection.
      socket.once('data', () => {
        socket.resetAndDestroy();
      });
    }).serve(new TcpEndpoint());
    await using proxy = new Proxy(
      { host: upstream.address.address, port: upstream.address.port },
      { clock: globalThis },
    );
    const reset = new Recorder('downstream');
    proxy.add(reset);
    const holds = new Watched(new Vanish({ stream: 'downstream' }));
    const held = proxy.add(holds);
    const late = new Watched(new Vanish({ stream: 'downstream' }));
    await using serving = await new Server((socket) => {
      // Before the proxy listens, so this runs while the proxy still has the connection.
      socket.once('close', () => {
        if (change === 'added') proxy.add(late);
        else held[Symbol.dispose]();
      });
      proxy.forward(socket);
    }).serve(new TcpEndpoint());
    const client = connect(serving.address.port, serving.address.address);
    client.on('error', () => {});
    client.write('x');
    await eventually(() => reset.ended, 'the socket to the upstream closes');

    client.resetAndDestroy();

    const watched = change === 'added' ? [holds, late] : [holds];
    await eventually(
      () => watched.every(({ settled }) => settled.length === 1),
      'each pipe returns',
    );
  }),
);

test('add acts on a connection that is open and on a later one', async () => {
  await using hop = await proxied();
  const open = await hop.connect();
  const atOpen = new Received(open.server);

  using _mark = hop.proxy.add(new Mark('!'));
  const later = await hop.connect();
  const atLater = new Received(later.server);
  open.client.write('a');
  later.client.write('b');

  await eventually(() => atOpen.text === 'a!', 'the open connection is marked');
  await eventually(() => atLater.text === 'b!', 'the later one is marked');
});

test('two toxics on one stream act in the order of their adds', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);

  using _first = hop.proxy.add(new Mark('1'));
  using _second = hop.proxy.add(new Mark('2'));
  client.write('x');

  await eventually(() => atServer.text === 'x12', 'x passes 1, then 2');
});

test('a toxic on one stream leaves the other stream as it is', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const atClient = new Received(client);

  using _mark = hop.proxy.add(new Mark('!'));
  client.write('up');
  server.write('down');

  await eventually(() => atServer.text === 'up!', 'upstream is marked');
  await eventually(() => atClient.text === 'down', 'downstream is not');
});

test('the return of pipe sends the end on, and a pipe that never returns holds it', async () => {
  class HoldEnd implements Toxic {
    readonly stream = 'upstream';
    async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
      for await (const chunk of chunks) await stub.write(chunk);
      await once(stub.signal, 'abort');
    }
  }
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const reached = new Recorder('upstream');
  hop.proxy.add(reached);
  const hold = hop.proxy.add(new HoldEnd());
  const passed = new Recorder('upstream');
  hop.proxy.add(passed);

  client.end('last');
  await eventually(() => atServer.text === 'last', 'the chunk passes');
  await eventually(() => reached.ended, 'the end reaches the toxic');
  await setImmediate();
  assert.equal(passed.ended, false, 'the end does not pass the toxic');
  const heldEnd = atServer.ended;
  hold[Symbol.dispose]();

  await eventually(() => atServer.ended, 'the end goes on at the removal');
  assert.equal(heldEnd, false, 'the end waits while pipe has not returned');
});

test('an error of the socket that sends is a throw of chunks, and a pipe that does not catch it ends the connection', async () => {
  const thrown: unknown[] = [];
  class Watch implements Toxic {
    readonly stream = 'upstream';
    async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
      try {
        for await (const chunk of chunks) await stub.write(chunk);
      } catch (error) {
        thrown.push(error);
        throw error;
      }
    }
  }
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  using _watch = hop.proxy.add(new Watch());

  client.resetAndDestroy();

  await eventually(() => atServer.closed, 'the server side closes');
  assert.ok(Error.isError(thrown[0]));
  assert.equal(Reflect.get(thrown[0], 'code'), 'ECONNRESET');
});

void test.each(
  [
    { call: 'reset', client: 'ECONNRESET', server: 'ECONNRESET' },
    { call: 'close', client: undefined, server: undefined },
  ] as const,
  ({ call, client: atClientCode, server: atServerCode }) =>
    test(`stub.${call}() ends both sockets, and each peer sees ${atClientCode ?? 'an end with no error'}`, async () => {
      class End implements Toxic {
        readonly stream = 'upstream';
        async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
          for await (const _chunk of chunks) {
            stub[call]();
            return;
          }
        }
      }
      await using hop = await proxied();
      const { client, server } = await hop.connect();
      const atClient = new Received(client);
      const atServer = new Received(server);
      using _end = hop.proxy.add(new End());

      client.write('go');

      await eventually(
        () => [atClient, atServer].every((at) => at.ended || at.closed),
        'both peers see the end of the connection',
      );
      assert.deepEqual(
        [atClient.error, atServer.error],
        [atClientCode, atServerCode],
      );
    }),
);

void test.each(
  [
    { after: 'no stage', latency: undefined },
    { after: 'a Latency', latency: 50 },
  ] as const,
  ({ after, latency }) =>
    test(`stub.close() after a write, with ${after} after it, delivers the bytes written and then ends both sockets`, async () => {
      class WriteThenClose implements Toxic {
        readonly stream = 'upstream';
        async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
          for await (const chunk of chunks) {
            await stub.write(chunk);
            stub.close();
            return;
          }
        }
      }
      await using hop = await proxied();
      const { client, server } = await hop.connect();
      const atClient = new Received(client);
      const atServer = new Received(server);
      using _close = hop.proxy.add(new WriteThenClose());
      using _latency =
        latency === undefined
          ? undefined
          : hop.proxy.add(new Latency({ stream: 'upstream', latency }));

      client.write('last');

      await eventually(
        () => [atClient, atServer].every((at) => at.ended || at.closed),
        'both peers see the end of the connection',
      );
      assert.equal(atServer.text, 'last');
    }),
);

test('at the removal, the signal aborts and chunks ends: what pipe gives then goes on, then the chunks that it did not take, then later chunks with no change', async () => {
  const seen: string[] = [];
  /** Takes one chunk, holds it, and takes no more until its removal. */
  class TakeOne implements Toxic {
    readonly stream = 'upstream';
    async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
      const iterator = chunks[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (first.done) return;
      await once(stub.signal, 'abort');
      seen.push(`aborted:${String(stub.signal.aborted)}`);
      seen.push(`then:${JSON.stringify(await iterator.next())}`);
      await stub.write(Buffer.concat([first.value, Buffer.from('(held)')]));
    }
  }
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const reached = new Recorder('upstream');
  hop.proxy.add(reached);
  const takeOne = hop.proxy.add(new TakeOne());
  const passed = new Recorder('upstream');
  hop.proxy.add(passed);
  client.write('a');
  await eventually(() => reached.text === 'a', 'a reaches the toxic');
  client.write('b');
  await eventually(() => reached.text === 'ab', 'b reaches the toxic');
  await setImmediate();
  assert.equal(passed.text, '', 'the toxic holds a, and b waits for it');
  const before = atServer.text;

  takeOne[Symbol.dispose]();
  await eventually(() => atServer.text === 'a(held)b', 'held, then untaken');
  client.write('c');

  await eventually(() => atServer.text === 'a(held)bc', 'later chunks pass');
  assert.equal(before, '');
  assert.deepEqual(seen, ['aborted:true', 'then:{"done":true}']);
});
