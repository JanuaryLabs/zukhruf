import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { LimitData } from '../index.ts';
import { Received, eventually, proxied } from '../testing/proxied.ts';

test('passes bytes bytes, cuts the chunk that crosses the count, then closes the connection', async () => {
  await using hop = await proxied();
  const { client, server } = await hop.connect();
  const atClient = new Received(client);
  const atServer = new Received(server);
  using _limit = hop.proxy.add(
    new LimitData({ stream: 'downstream', bytes: 3 }),
  );

  server.write('abcdef');

  await eventually(() => atClient.ended && atServer.ended, 'both sides close');
  assert.equal(atClient.text, 'abc');
});
