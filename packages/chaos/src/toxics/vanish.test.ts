import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

import { test } from '@zukhruf/parameterized-test';

import { Vanish } from '../index.ts';
import { Received, Recorder, eventually, proxied } from '../testing/proxied.ts';

void test.each(
  [{ gone: 'destroy' }, { gone: 'resetAndDestroy' }] as const,
  ({ gone }) =>
    test(`on both streams, no byte, no end and no error of a client that is gone by ${gone}() reaches the server, and the server's bytes and end never reach the client`, async () => {
      await using hop = await proxied();
      const { client, server } = await hop.connect();
      const atServer = new Received(server);
      const atClient = new Received(client);
      const upReached = new Recorder('upstream');
      const downReached = new Recorder('downstream');
      hop.proxy.add(upReached);
      hop.proxy.add(downReached);
      using _up = hop.proxy.add(new Vanish({ stream: 'upstream' }));
      using _down = hop.proxy.add(new Vanish({ stream: 'downstream' }));
      const upPassed = new Recorder('upstream');
      const downPassed = new Recorder('downstream');
      hop.proxy.add(upPassed);
      hop.proxy.add(downPassed);

      server.end('bye');
      client.write('last words');
      await eventually(
        () => upReached.text === 'last words' && downReached.ended,
        'the bytes of both and the end of the server reach their vanish',
      );
      await setImmediate();
      assert.deepEqual([downPassed.text, downPassed.ended], ['', false]);
      const atClientBefore = [atClient.text, atClient.ended];
      client[gone]();
      await eventually(() => upReached.ended, 'the end reaches the vanish');
      await setImmediate();
      assert.deepEqual([upPassed.text, upPassed.ended], ['', false]);

      assert.deepEqual(atClientBefore, ['', false]);
      assert.deepEqual(
        [atServer.text, atServer.ended, atServer.closed, atServer.error],
        ['', false, false, undefined],
      );
      hop.proxy.add({
        stream: 'upstream',
        pipe: (_chunks, stub) => stub.write(Buffer.from('first')),
      });
      await eventually(
        () => atServer.ended || atServer.closed,
        'the server reads what comes first on its socket',
      );
      assert.deepEqual([atServer.text, atServer.error], ['first', undefined]);
    }),
);

test('the disposal of the proxy still destroys the socket to the upstream that a vanish keeps open', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const reached = new Recorder('upstream');
  hop.proxy.add(reached);
  hop.proxy.add(new Vanish({ stream: 'upstream' }));
  hop.proxy.add(new Vanish({ stream: 'downstream' }));
  const passed = new Recorder('upstream');
  hop.proxy.add(passed);
  client.destroy();
  await eventually(() => reached.ended, 'the end reaches the vanish');
  await setImmediate();
  assert.equal(passed.ended, false, 'the vanish holds the end');

  await hop.proxy[Symbol.asyncDispose]();

  await eventually(
    () => atServer.ended || atServer.closed,
    'the server sees it',
  );
});

test('at the removal, later chunks and the end pass again, and what it dropped stays dropped', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  const reached = new Recorder('upstream');
  hop.proxy.add(reached);
  const vanish = hop.proxy.add(new Vanish({ stream: 'upstream' }));
  const passed = new Recorder('upstream');
  hop.proxy.add(passed);
  client.write('dropped');
  await eventually(() => reached.text === 'dropped', 'the chunk arrives');
  await setImmediate();

  vanish[Symbol.dispose]();
  await setImmediate();
  assert.equal(passed.text, '', 'the dropped chunk stays dropped');
  client.end('later');

  await eventually(() => atServer.ended, 'the end passes');
  assert.equal(atServer.text, 'later');
});

void test.each(
  [
    { gone: 'end', error: undefined },
    { gone: 'resetAndDestroy', error: 'ECONNRESET' },
  ] as const,
  ({ gone, error }) =>
    test(`at the removal, the ${gone}() of a client that came before it reaches the server, and what it dropped stays dropped`, async () => {
      await using hop = await proxied();
      const { client, server } = await hop.connect();
      const atServer = new Received(server);
      const reached = new Recorder('upstream');
      hop.proxy.add(reached);
      const vanish = hop.proxy.add(new Vanish({ stream: 'upstream' }));
      const passed = new Recorder('upstream');
      hop.proxy.add(passed);
      client.write('dropped');
      await eventually(() => reached.text === 'dropped', 'the chunk arrives');
      client[gone]();
      await eventually(() => reached.ended, 'the end reaches the vanish');
      await setImmediate();
      assert.equal(passed.ended, false, 'the vanish holds the end');

      vanish[Symbol.dispose]();

      await eventually(
        () => atServer.ended || atServer.closed,
        'the server sees it',
      );
      assert.deepEqual([atServer.text, atServer.error], ['', error]);
    }),
);
