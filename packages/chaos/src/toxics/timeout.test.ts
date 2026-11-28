import assert from 'node:assert/strict';

import { createClock } from '@sinonjs/fake-timers';

import { test } from '@zukhruf/parameterized-test';

import { Timeout } from '../index.ts';
import { Received, eventually, proxied, settle } from '../testing/proxied.ts';

test('timeout 0 on both streams is a partition: no byte passes, no socket closes, and the end of a peer still goes through', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const atClient = new Received(client);
  using _up = hop.proxy.add(new Timeout({ stream: 'upstream', timeout: 0 }));
  using _down = hop.proxy.add(
    new Timeout({ stream: 'downstream', timeout: 0 }),
  );

  client.write('ping');
  server.write('pong');
  await settle();
  const during = [atServer.text, atClient.text, atServer.ended, atClient.ended];
  client.end();

  await eventually(() => atServer.ended, "the client's end reaches the server");
  assert.deepEqual(during, ['', '', false, false]);
});

test('timeout closes the connection after timeout ms with no chunk, and each dropped chunk starts the wait again', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const atClient = new Received(client);
  using _timeout = hop.proxy.add(
    new Timeout({ stream: 'upstream', timeout: 1_000 }),
  );
  await eventually(() => clock.countTimers() === 1, 'the wait starts');

  await clock.tickAsync(900);
  client.write('dropped');
  await settle();
  await clock.tickAsync(900);
  await settle();
  const atRestart = [atServer.text, atServer.ended, atClient.ended];
  await clock.tickAsync(100);

  await eventually(
    () => atServer.ended && atClient.ended,
    'both peers see the close',
  );
  assert.deepEqual(atRestart, ['', false, false]);
});

test('at the removal of a timeout 0, later chunks pass, and the dropped ones stay dropped', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const partition = hop.proxy.add(
    new Timeout({ stream: 'upstream', timeout: 0 }),
  );
  client.write('dropped');
  await settle();

  partition[Symbol.dispose]();
  client.write('later');

  await eventually(() => atServer.text === 'later', 'later passes');
});

test('a removal before the timeout ends leaves the connection open, and later chunks pass', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const atClient = new Received(client);
  const timeout = hop.proxy.add(
    new Timeout({ stream: 'upstream', timeout: 1_000 }),
  );
  await eventually(() => clock.countTimers() === 1, 'the wait starts');

  timeout[Symbol.dispose]();
  await clock.tickAsync(1_000);
  client.write('later');

  await eventually(() => atServer.text === 'later', 'later passes');
  assert.deepEqual(
    [atClient.ended, atServer.ended, clock.countTimers()],
    [false, false, 0],
  );
});
