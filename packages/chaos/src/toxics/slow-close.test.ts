import assert from 'node:assert/strict';

import { createClock } from '@sinonjs/fake-timers';

import { test } from '@zukhruf/parameterized-test';

import { SlowClose } from '../index.ts';
import { Received, Recorder, eventually, proxied } from '../testing/proxied.ts';

test('chunks pass at once, and the end reaches the other side delay ms after the stream ended', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atClient = new Received(client);
  using _slow = hop.proxy.add(
    new SlowClose({ stream: 'downstream', delay: 1_000 }),
  );
  const passed = new Recorder('downstream');
  hop.proxy.add(passed);

  server.end('bye');
  await eventually(() => atClient.text === 'bye', 'the chunk passes');
  await eventually(() => clock.countTimers() === 1, 'the close waits');
  await clock.tickAsync(999);
  assert.equal(passed.ended, false, 'the end does not pass at 999');
  const before = atClient.ended;
  await clock.tickAsync(1);

  await eventually(() => atClient.ended, 'the end passes');
  assert.equal(before, false);
});

test('a reset of the sending side waits delay ms too, then the other side sees ECONNRESET', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atClient = new Received(client);
  using _slow = hop.proxy.add(
    new SlowClose({ stream: 'downstream', delay: 1_000 }),
  );
  const passed = new Recorder('downstream');
  hop.proxy.add(passed);

  server.resetAndDestroy();
  await eventually(() => clock.countTimers() === 1, 'the close waits');
  await clock.tickAsync(999);
  assert.equal(passed.ended, false, 'the reset does not pass at 999');
  const before = atClient.closed;
  await clock.tickAsync(1);

  await eventually(() => atClient.closed, 'the reset passes');
  assert.deepEqual([before, atClient.error], [false, 'ECONNRESET']);
});

test('a removal during the wait sends the end on at once', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atClient = new Received(client);
  const slow = hop.proxy.add(
    new SlowClose({ stream: 'downstream', delay: 1_000 }),
  );
  server.end('bye');
  await eventually(() => clock.countTimers() === 1, 'the close waits');

  slow[Symbol.dispose]();

  await eventually(() => atClient.ended, 'the end passes');
  assert.equal(atClient.text, 'bye');
});
