import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type ServerResponse, createServer } from 'node:http';

import { Latch } from '@zukhruf/async';

/**
 * A server on this machine that a step of a Dockerfile asks, so a test knows
 * that the build runs that step. The step waits until `open()`. The step is an
 * ADD, because the engine itself fetches its URL: a RUN needs `network: host`,
 * which buildx 0.39 refuses to a build of Compose.
 */
export async function buildGate() {
  const opened = new Latch();
  const asked: ServerResponse[] = [];
  const server = createServer((_request, response) => {
    asked.push(response);
    void opened.wait().then(() => response.end());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  /** Of this gate alone, so no earlier build has it in the cache. */
  const url = `http://127.0.0.1:${address.port}/${randomUUID()}`;
  return {
    url,
    step: `ADD ${url} /gate`,
    open: () => opened.open(),
    /** How many steps asked. */
    asked: () => asked.length,
    async untilAsked(signal: AbortSignal) {
      if (asked.length === 0) await once(server, 'request', { signal });
    },
    /** Waits until each step that asked is gone. */
    async untilLeft(signal: AbortSignal) {
      for (const response of asked)
        if (!response.closed) await once(response, 'close', { signal });
    },
    async [Symbol.asyncDispose]() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
