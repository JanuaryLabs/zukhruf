import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { test } from '@zukhruf/parameterized-test';

import { Latency } from '../index.ts';
import { Received, Recorder, eventually, proxied } from '../testing/proxied.ts';

test('each chunk reaches the other side latency ms after it reached the proxy, in order, each from its own arrival', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const reached = new Recorder('upstream');
  hop.proxy.add(reached);
  using _latency = hop.proxy.add(
    new Latency({ stream: 'upstream', latency: 1_000 }),
  );
  const passed = new Recorder('upstream');
  hop.proxy.add(passed);

  client.write('a');
  await eventually(() => clock.countTimers() === 1, 'a waits');
  await clock.tickAsync(500);
  client.write('b');
  await eventually(() => reached.text === 'ab', 'b reaches the latency');
  await setImmediate();
  assert.equal(passed.text, '', 'neither passes at 500');
  const atStart = atServer.text;
  await clock.tickAsync(499);
  assert.equal(passed.text, '', 'neither passes at 999');
  const before = atServer.text;
  await clock.tickAsync(1);
  assert.equal(passed.text, 'a', 'a passes at 1000, without b');
  await eventually(() => atServer.text === 'a', 'a arrives at 1000');
  await clock.tickAsync(499);
  assert.equal(passed.text, 'a', 'b does not pass at 1499');
  const between = atServer.text;
  await clock.tickAsync(1);

  await eventually(() => atServer.text === 'ab', 'b arrives at 1500');
  assert.deepEqual([atStart, before, between], ['', '', 'a']);
});

test("the end of a side reaches the other side latency ms late, as the client's end with allowHalfOpen", async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  using _latency = hop.proxy.add(
    new Latency({ stream: 'upstream', latency: 1_000 }),
  );
  const passed = new Recorder('upstream');
  hop.proxy.add(passed);

  client.end();
  await eventually(() => clock.countTimers() === 1, 'the end waits');
  await clock.tickAsync(999);
  assert.equal(passed.ended, false, 'the end does not pass at 999');
  const before = atServer.ended;
  await clock.tickAsync(1);

  await eventually(() => atServer.ended, 'the end arrives at 1000');
  assert.equal(before, false);
});

test('at the removal, the chunks that the latency holds go on with no more delay, and later chunks pass at once', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const latency = hop.proxy.add(
    new Latency({ stream: 'upstream', latency: 60_000 }),
  );
  client.write('held');
  await eventually(() => clock.countTimers() === 1, 'the chunk waits');

  latency[Symbol.dispose]();
  await eventually(() => atServer.text === 'held', 'the held chunk goes on');
  client.write(' later');

  await eventually(() => atServer.text === 'held later', 'later chunks pass');
  assert.equal(clock.countTimers(), 0);
});

test('an error of the side that sends reaches the other side latency ms late, as a reset', async () => {
  const clock = createClock();
  await using hop = await proxied(clock);
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  using _latency = hop.proxy.add(
    new Latency({ stream: 'upstream', latency: 1_000 }),
  );
  const passed = new Recorder('upstream');
  hop.proxy.add(passed);

  client.resetAndDestroy();
  await eventually(() => clock.countTimers() === 1, 'the error waits');
  await clock.tickAsync(999);
  assert.equal(passed.ended, false, 'the error does not pass at 999');
  const before = atServer.closed;
  await clock.tickAsync(1);

  await eventually(() => atServer.closed, 'the server closes');
  assert.deepEqual([before, atServer.error], [false, 'ECONNRESET']);
});
