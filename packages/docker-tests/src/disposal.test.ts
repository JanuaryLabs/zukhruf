import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ConnectionFailedError, Docker, DockerError } from '@zukhruf/docker';

import { connect, containerBody } from './testing/engine.ts';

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
    await using cleaner = await connect(t.signal);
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
