import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';

import { ConnectionFailedError, Docker, DockerError } from './index.ts';
import { IMAGE, connect, containerBody } from './testing/engine.ts';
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

describe('disposal of a client with open streams', () => {
  test('an open followLogs() and an open spawn() iteration reject with a DockerError that says that the client was disposed', async (t) => {
    // Arrange
    await using cleaner = await connect(IMAGE, t.signal);
    const docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    // The disposal of the client is the act, so another client removes the container.
    await using owned = await cleaner.containers.create(
      await containerBody(t.signal, {
        Cmd: ['sh', '-c', 'echo up; sleep 300'],
      }),
    );
    await owned.start();
    const container = await docker.containers.find(owned.id);
    assert.ok(container);
    const logs = container.followLogs()[Symbol.asyncIterator]();
    await logs.next();
    const sleeper = await container.spawn({
      Cmd: ['sh', '-c', 'echo up; sleep 300'],
    });
    const exec = sleeper[Symbol.asyncIterator]();
    await exec.next();
    const logged = logs.next();
    const output = exec.next();
    for (const each of [logged, output]) each.catch(() => undefined);

    // Act
    await docker[Symbol.asyncDispose]();

    // Assert
    await rejectsAsDisposed(logged);
    await rejectsAsDisposed(output);
  });
});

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
