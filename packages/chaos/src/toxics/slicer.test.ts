import assert from 'node:assert/strict';

import { createClock } from '@sinonjs/fake-timers';

import { test } from '@zukhruf/parameterized-test';

import { Slicer } from '../index.ts';
import { Received, eventually, proxied, settle } from '../testing/proxied.ts';

test('splits a chunk into pieces of about averageSize bytes by halving it, and waits delay ms after each piece', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  using _slicer = hop.proxy.add(
    new Slicer({
      stream: 'upstream',
      averageSize: 2,
      sizeVariation: 0,
      delay: 100,
    }),
  );

  client.write('abcdef');
  const seen: string[] = [];
  for (const expected of ['a', 'abc', 'abcd', 'abcdef']) {
    await eventually(() => atServer.text.length >= expected.length, expected);
    await settle();
    seen.push(atServer.text);
    await clock.tickAsync(100);
  }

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
      delay: 60_000,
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
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  using _slicer = hop.proxy.add(
    new Slicer({
      stream: 'upstream',
      averageSize: 4,
      sizeVariation: 4,
      delay: 100,
    }),
  );
  const sent =
    'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ+-';

  client.write(sent);
  const pieces: number[] = [];
  let length = 0;
  while (length < sent.length) {
    await eventually(() => atServer.text.length > length, 'a piece');
    pieces.push(atServer.text.length - length);
    length = atServer.text.length;
    await clock.tickAsync(100);
  }

  assert.equal(atServer.text, sent);
  assert.ok(pieces.length > 1, `pieces: ${pieces.join(',')}`);
  assert.ok(
    pieces.every((size) => size <= 8),
    `pieces: ${pieces.join(',')}`,
  );
});
