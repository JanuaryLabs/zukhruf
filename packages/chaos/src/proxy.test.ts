import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, connect } from 'node:net';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { Server, TcpEndpoint } from '@zukhruf/net';
import { test } from '@zukhruf/parameterized-test';

import { Latency, Proxy, type Toxic, type ToxicStub } from './index.ts';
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
