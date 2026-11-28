import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { StallAfter } from '../index.ts';
import { Received, eventually, proxied, settle } from '../testing/proxied.ts';

test('passes bytes bytes, then holds each later byte and the end, keeps the connection open, and reached settles', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atClient = new Received(client);
  const stall = new StallAfter({ stream: 'downstream', bytes: 3 });
  using _stall = hop.proxy.add(stall);

  server.end('abcdef');
  await stall.reached;
  await eventually(() => atClient.text === 'abc', 'three bytes pass');
  await settle();

  assert.deepEqual(
    [atClient.text, atClient.ended, atClient.closed],
    ['abc', false, false],
  );
});

test('counts the bytes of each connection, and stalls a later connection too', async () => {
  await using hop = await proxied();
  using _stall = hop.proxy.add(
    new StallAfter({ stream: 'downstream', bytes: 3 }),
  );
  const first = await hop.connect();
  const atFirst = new Received(first.client);
  first.server.write('abcdef');
  await eventually(() => atFirst.text === 'abc', 'the first stalls');

  const later = await hop.connect();
  const atLater = new Received(later.client);
  later.server.write('uvwxyz');

  await eventually(() => atLater.text === 'uvw', 'the later one passes three');
  await settle();
  assert.deepEqual([atFirst.text, atLater.text], ['abc', 'uvw']);
});

test('at the removal, what it holds goes on: the rest of the chunk, the later chunks and the end', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atClient = new Received(client);
  const stall = new StallAfter({ stream: 'downstream', bytes: 3 });
  const added = hop.proxy.add(stall);
  server.write('abcdef');
  await eventually(() => atClient.text === 'abc', 'three bytes pass');
  server.end('ghi');
  await settle();

  added[Symbol.dispose]();

  await eventually(() => atClient.ended, 'the end goes on');
  assert.equal(atClient.text, 'abcdefghi');
});

test('counts the bytes across chunks: the chunk that crosses the count passes up to it, and the rest waits for the removal', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atClient = new Received(client);
  const added = hop.proxy.add(
    new StallAfter({ stream: 'downstream', bytes: 3 }),
  );
  server.write('ab');
  await eventually(() => atClient.text === 'ab', 'the first chunk passes');
  server.write('cdef');
  await eventually(() => atClient.text === 'abc', 'one more byte passes');
  await settle();
  const stalled = atClient.text;

  added[Symbol.dispose]();

  await eventually(() => atClient.text === 'abcdef', 'the rest goes on');
  assert.equal(stalled, 'abc');
});
