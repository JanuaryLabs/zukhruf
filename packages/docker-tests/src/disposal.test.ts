import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ConnectionFailedError, Docker, DockerError } from '@zukhruf/docker';

import {
  SSH_HOST,
  clientFlags,
  engineForSshd,
  engineVariables,
  ready,
  skipWithout,
  startEngineSshd,
} from './testing/engine-sshd.ts';
import { connect, containerBody } from './testing/engine.ts';
import {
  ENTRY,
  inheritedEnvironment,
  lastJson,
  runScenario,
} from './testing/scenario.ts';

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

const sshEngine = await engineForSshd();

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

  test(
    'through ssh, the iterations reject, the SSH connection ends, and the process exits by itself',
    { skip: skipWithout(sshEngine) },
    async (t) => {
      // Arrange
      await using sshd = await startEngineSshd(
        engineVariables(ready(sshEngine)),
      );
      const sshFlags = await clientFlags(sshd);
      const body = await containerBody(t.signal, {
        Cmd: ['sh', '-c', 'echo up; sleep 300'],
      });
      await using cleaner = await connect(t.signal);
      await using container = await cleaner.containers.create(body);
      await container.start();
      const scenario = `
import { Docker, DockerError } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
  host: ${JSON.stringify(SSH_HOST)},
  sshFlags: ${JSON.stringify(sshFlags)},
});
const container = await docker.containers.find(${JSON.stringify(container.id)});
const logs = container.followLogs()[Symbol.asyncIterator]();
await logs.next();
const sleeper = await container.spawn({ Cmd: ['sh', '-c', 'echo up; sleep 300'] });
const exec = sleeper[Symbol.asyncIterator]();
await exec.next();
const ended = (iterator) => iterator.next().then(
  ({ done }) => 'resolved, done: ' + done,
  (error) => (error instanceof DockerError ? error.message : 'other: ' + error),
);
const pending = [ended(logs), ended(exec)];
await docker[Symbol.asyncDispose]();
console.log(JSON.stringify(await Promise.all(pending)));
`;

      // Act
      const result = await runScenario(
        scenario,
        inheritedEnvironment(),
        t.signal,
      );

      // Assert
      assert.equal(result.exitCode, 0, result.stderr);
      const rejections: unknown = lastJson(result);
      assert.match(String(Reflect.get(Object(rejections), 0)), DISPOSED);
      assert.match(String(Reflect.get(Object(rejections), 1)), DISPOSED);
      await sshd.connectionsEnded({ signal: t.signal });
    },
  );
});
