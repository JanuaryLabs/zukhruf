import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Vanish } from '../index.ts';
import { Received, eventually, proxied, settle } from '../testing/proxied.ts';

void test.each(
  [{ gone: 'destroy' }, { gone: 'resetAndDestroy' }] as const,
  ({ gone }) =>
    test(`on both streams, no byte, no end and no error of a client that is gone by ${gone}() reaches the server, and the server's bytes and end never reach the client`, async () => {
      await using hop = await proxied();
      const { client, server } = await hop.connect();
      const atServer = new Received(server);
      const atClient = new Received(client);
      using _up = hop.proxy.add(new Vanish({ stream: 'upstream' }));
      using _down = hop.proxy.add(new Vanish({ stream: 'downstream' }));

      server.end('bye');
      client.write('last words');
      await settle();
      const atClientBefore = [atClient.text, atClient.ended];
      client[gone]();
      await settle();

      assert.deepEqual(atClientBefore, ['', false]);
      assert.deepEqual(
        [atServer.text, atServer.ended, atServer.closed, atServer.error],
        ['', false, false, undefined],
      );
    }),
);

test('the disposal of the proxy still destroys the socket to the upstream that a vanish keeps open', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atServer = new Received(server);
  hop.proxy.add(new Vanish({ stream: 'upstream' }));
  hop.proxy.add(new Vanish({ stream: 'downstream' }));
  client.destroy();
  await settle();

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
  const vanish = hop.proxy.add(new Vanish({ stream: 'upstream' }));
  client.write('dropped');
  await settle();

  vanish[Symbol.dispose]();
  client.end('later');

  await eventually(() => atServer.ended, 'the end passes');
  assert.equal(atServer.text, 'later');
});
