import { once } from 'node:events';
import { createServer } from 'node:http';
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
