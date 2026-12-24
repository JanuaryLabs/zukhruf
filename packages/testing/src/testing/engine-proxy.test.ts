import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type IncomingMessage, createServer, get } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';

import { untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { EngineProxy } from './engine-proxy.ts';

void test.each([{ leaves: 'before' }, { leaves: 'after' }], ({ leaves }) =>
  test(`the disposal ends an intercepted long poll whose client left ${leaves} the headers of the answer (#7088)`, async (t) => {
    // Arrange: the engine sends the headers of the wait and never ends its
    // body, as for a container that keeps running.
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-engine-',
    );
    const path = join(directory.path, 'engine.sock');
    await using proxy = await EngineProxy.start(`unix://${path}`);
    const engine = createServer((_request, response) => {
      response.flushHeaders();
    });
    try {
      engine.listen(path);
      await once(engine, 'listening', { signal: t.signal });
      const held = proxy.hold('POST', '/containers/a/wait', () => true);
      const client = connect(proxy.host.slice('unix://'.length));
      client.write(
        'POST /v1.44/containers/a/wait HTTP/1.1\r\nHost: engine\r\n\r\n',
      );
      await untilAborted(held.reached, t.signal);
      if (leaves === 'after') {
        held.release();
        await once(client, 'data', { signal: t.signal });
      }
      client.destroy();
      await untilAborted(held.left, t.signal);
      held.release();

      // Act and assert: the disposal resolves while the engine still runs.
      await untilAborted(proxy[Symbol.asyncDispose](), t.signal);
    } finally {
      engine.closeAllConnections();
      engine.close();
    }
  }),
);

void test('the client gets an error when the engine dies in the middle of an answer', async (t) => {
  // Arrange: the engine sends its headers and a part of the body.
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-engine-',
  );
  const path = join(directory.path, 'engine.sock');
  await using proxy = await EngineProxy.start(`unix://${path}`);
  const engine = createServer((_request, response) => {
    response.write('part');
  });
  try {
    engine.listen(path);
    await once(engine, 'listening', { signal: t.signal });
    const answered = Promise.withResolvers<IncomingMessage>();
    get(
      {
        socketPath: proxy.host.slice('unix://'.length),
        path: '/v1.44/containers/a/logs',
      },
      answered.resolve,
    ).once('error', answered.reject);
    const answer = await untilAborted(answered.promise, t.signal);
    await once(answer, 'data', { signal: t.signal });

    // Act
    const rest = answer.toArray({ signal: t.signal });
    engine.closeAllConnections();

    // Assert
    await assert.rejects(rest, { code: 'ECONNRESET' });
  } finally {
    engine.closeAllConnections();
    engine.close();
  }
});
