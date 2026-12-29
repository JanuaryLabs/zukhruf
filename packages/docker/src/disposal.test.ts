import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';

import { ConnectionFailedError, Docker, DockerError } from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';

const DISPOSED = /client was disposed/;

/** `call` rejects with the DockerError of the disposal, and not as a lost connection. */
async function rejectsAsDisposed(call: Promise<unknown>): Promise<void> {
  await assert.rejects(call, (error) => {
    assert.ok(error instanceof DockerError);
    assert.equal(error instanceof ConnectionFailedError, false);
    assert.match(error.message, DISPOSED);
    return true;
  });
}

describe('requests during and after disposal', () => {
  test('through a Unix socket, a request in flight and a request after disposal started reject with the DockerError of disposal, and the second one reaches no engine', async () => {
    // Arrange: the engine never answers /info.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const reached = new Latch();
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request) => {
        if (request.url === '/v1.51/info') reached.open();
      },
    });
    const docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const inFlight = docker.info();
    inFlight.catch(() => undefined);
    await reached.wait();

    // Act
    const disposing = docker[Symbol.asyncDispose]();
    const late = docker.info();
    late.catch(() => undefined);
    await disposing;

    // Assert
    await rejectsAsDisposed(inFlight);
    await rejectsAsDisposed(late);
    assert.equal(
      engine.paths.filter((path) => path === '/v1.51/info').length,
      1,
    );
  });
});
