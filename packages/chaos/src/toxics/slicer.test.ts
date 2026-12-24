import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { test } from '@zukhruf/parameterized-test';

import { Slicer, type Toxic, type ToxicStub } from '../index.ts';
import { Received, Recorder, eventually, proxied } from '../testing/proxied.ts';

test('splits a chunk into pieces of about averageSize bytes by halving it, and waits delay microseconds after each piece', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  using _slicer = hop.proxy.add(
    new Slicer({
      stream: 'upstream',
      averageSize: 2,
      sizeVariation: 0,
      delay: 100_000,
    }),
  );
  const passed = new Recorder('upstream');
  hop.proxy.add(passed);

  client.write('abcdef');
  const seen: string[] = [];
  const given: string[] = [];
  for (const expected of ['a', 'abc', 'abcd', 'abcdef']) {
    await eventually(() => atServer.text.length >= expected.length, expected);
    await setImmediate();
    given.push(passed.text);
    seen.push(atServer.text);
    await clock.tickAsync(100);
  }

  assert.deepEqual(given, ['a', 'abc', 'abcd', 'abcdef']);
  assert.deepEqual(seen, ['a', 'abc', 'abcd', 'abcdef']);
});

test('at the removal, the rest of the chunk goes on with no more delay', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const slicer = hop.proxy.add(
    new Slicer({
      stream: 'upstream',
      averageSize: 1,
      sizeVariation: 0,
      delay: 60_000_000,
    }),
  );
  client.write('abcd');
  await eventually(() => atServer.text === 'a', 'the first piece');

  slicer[Symbol.dispose]();

  await eventually(() => atServer.text === 'abcd', 'the rest goes on');
});

void test.each(
  [
    { averageSize: 0, sizeVariation: 0 },
    { averageSize: 4, sizeVariation: -1 },
    { averageSize: 4, sizeVariation: 5 },
    { averageSize: 0.5, sizeVariation: 0 },
    { averageSize: 4.5, sizeVariation: 0 },
    { averageSize: 4, sizeVariation: 1.5 },
    { averageSize: 4, sizeVariation: 0, delay: 1.5 },
  ],
  (options) =>
    test(`refuses ${JSON.stringify(options)} with a RangeError, as Toxiproxy's Validate`, () => {
      assert.throws(
        () => new Slicer({ stream: 'upstream', delay: 0, ...options }),
        RangeError,
      );
    }),
);

test('a sizeVariation up to averageSize is valid, and each piece is at most averageSize + sizeVariation bytes, with the bytes in order', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  using _slicer = hop.proxy.add(
    new Slicer({
      stream: 'upstream',
      averageSize: 4,
      sizeVariation: 4,
      delay: 0,
    }),
  );
  const pieces: number[] = [];
  using _pieces = hop.proxy.add(
    new (class Pieces implements Toxic {
      readonly stream = 'upstream';
      async pipe(chunks: AsyncIterable<Buffer>, stub: ToxicStub) {
        for await (const chunk of chunks) {
          pieces.push(chunk.length);
          await stub.write(chunk);
        }
      }
    })(),
  );
  const sent = Array.from({ length: 4096 }, (_, index) =>
    String.fromCharCode(33 + (index % 94)),
  ).join('');

  client.write(sent);
  await eventually(() => atServer.text.length >= sent.length, 'every piece');

  assert.equal(atServer.text, sent);
  assert.ok(pieces.length > 1, `pieces: ${pieces.join(',')}`);
  assert.ok(
    pieces.every((size) => size <= 8),
    `pieces: ${pieces.join(',')}`,
  );
});
