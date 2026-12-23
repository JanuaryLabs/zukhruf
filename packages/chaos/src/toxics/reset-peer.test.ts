import assert from 'node:assert/strict';

import { createClock } from '@sinonjs/fake-timers';

import { test } from '@zukhruf/parameterized-test';

import { ResetPeer } from '../index.ts';
import { Received, eventually, proxied } from '../testing/proxied.ts';

test('at the first chunk, after timeout ms, the client and the server each see ECONNRESET, and the chunk drops', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const atClient = new Received(client);
  using _reset = hop.proxy.add(
    new ResetPeer({ stream: 'upstream', timeout: 1_000 }),
  );

  client.write('first');
  await eventually(() => clock.countTimers() === 1, 'the reset waits');
  await clock.tickAsync(999);
  server.write('still open');
  await eventually(
    () => atClient.text === 'still open' || atClient.closed,
    'a byte crosses the open connection at 999',
  );
  const before = [atClient.closed, atServer.closed];
  await clock.tickAsync(1);

  await eventually(() => atClient.closed && atServer.closed, 'both close');
  assert.deepEqual(before, [false, false]);
  assert.deepEqual(
    [atClient.error, atServer.error, atServer.text],
    ['ECONNRESET', 'ECONNRESET', ''],
  );
});

test('a removal before the timeout ends leaves the connection open, and later chunks pass', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const atClient = new Received(client);
  const reset = hop.proxy.add(
    new ResetPeer({ stream: 'upstream', timeout: 1_000 }),
  );
  client.write('first');
  await eventually(() => clock.countTimers() === 1, 'the reset waits');

  reset[Symbol.dispose]();
  await clock.tickAsync(1_000);
  client.write('later');

  await eventually(() => atServer.text === 'later', 'later passes');
  assert.deepEqual([atClient.closed, atServer.closed], [false, false]);
});

test('an end before any chunk starts the reset too, as Toxiproxy takes the end as it takes a chunk', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const atClient = new Received(client);
  using _reset = hop.proxy.add(
    new ResetPeer({ stream: 'upstream', timeout: 1_000 }),
  );

  client.end();
  await eventually(() => clock.countTimers() === 1, 'the reset waits');
  await clock.tickAsync(1_000);

  await eventually(() => atClient.closed && atServer.closed, 'both close');
  assert.deepEqual(
    [atClient.error, atServer.error],
    ['ECONNRESET', 'ECONNRESET'],
  );
});
