import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate as nextMacrotask } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { Latch } from '@zukhruf/async';
import { Server, TcpEndpoint } from '@zukhruf/net';
import { OpenChannelError } from '@zukhruf/ssh';
import { KeyError } from '@zukhruf/ssh/knownhosts';

import { ConnectionFailedError, Docker } from './index.ts';
import {
  SSH_HOST,
  clientFlags,
  engineForSshd,
  engineVariables,
  ready,
  skipWithout,
  startEngineSshd,
} from './testing/engine-sshd.ts';
import { IMAGE, TEST_LABEL, withProcess } from './testing/engine.ts';
import {
  ENTRY,
  inheritedEnvironment,
  lastJson,
  runScenario,
} from './testing/scenario.ts';

const engine = await engineForSshd();
const skip = skipWithout(engine);

/** Whether `promise` settled before the next turn of the event loop. */
async function settledNow(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await nextMacrotask();
  return settled;
}

describe('the SSH connection of an ssh:// host', () => {
  test(
    'without ConnectTimeout in sshFlags, connect() to a server that never answers rejects with a ConnectionFailedError once 30 s pass on the clock of the client, and not before',
    { skip },
    async (t) => {
      // Arrange
      await using sshd = await startEngineSshd(engineVariables(ready(engine)));
      const accepted = new Latch();
      await using silent = await new Server(() => accepted.open()).serve(
        new TcpEndpoint(),
      );
      const sshFlags = await clientFlags(sshd, { port: silent.address.port });
      const clock = createClock();
      const connected = Docker.connect({
        clock,
        environment: process.env,
        host: SSH_HOST,
        sshFlags,
        signal: t.signal,
      });
      connected.catch(() => undefined);
      await accepted.wait();

      // Act
      clock.tick(29_999);
      const settledBefore = await settledNow(connected);
      clock.tick(1);
      const settledAt = await settledNow(connected);

      // Assert
      assert.deepEqual(
        { settledBefore, settledAt },
        {
          settledBefore: false,
          settledAt: true,
        },
      );
      await assert.rejects(connected, (error) => {
        assert.ok(error instanceof ConnectionFailedError);
        assert.equal(error.host, SSH_HOST);
        // @zukhruf/ssh names the phase that timed out, over the TimeoutError of the limit.
        assert.ok(Error.isError(error.cause));
        assert.match(error.cause.message, /connection timed out during the /);
        assert.ok(error.cause.cause instanceof DOMException);
        assert.equal(error.cause.cause.name, 'TimeoutError');
        return true;
      });
    },
  );

  test(
    'a host key that the known hosts file does not have rejects connect() with a ConnectionFailedError whose cause is the KeyError of @zukhruf/ssh',
    { skip },
    async (t) => {
      // Arrange
      await using sshd = await startEngineSshd(engineVariables(ready(engine)));
      const sshFlags = await clientFlags(sshd, { knownHosts: '' });

      // Act
      const connected = Docker.connect({
        clock: globalThis,
        environment: process.env,
        host: SSH_HOST,
        sshFlags,
        signal: t.signal,
      });

      // Assert
      await assert.rejects(connected, (error) => {
        assert.ok(error instanceof ConnectionFailedError);
        assert.equal(error.host, SSH_HOST);
        assert.ok(error.cause instanceof KeyError, String(error));
        assert.deepEqual(error.cause.want, []);
        return true;
      });
    },
  );
});

describe('the engine socket of an ssh:// host', () => {
  test(
    'when docker context inspect fails on the SSH server, connect() rejects with a ConnectionFailedError that gives its standard error, and the SSH connection ends',
    { skip },
    async (t) => {
      // Arrange
      const { PATH } = engineVariables(ready(engine));
      await using sshd = await startEngineSshd({
        PATH,
        DOCKER_CONTEXT: 'no-such-context',
      });
      const sshFlags = await clientFlags(sshd);

      // Act
      const connected = Docker.connect({
        clock: globalThis,
        environment: process.env,
        host: SSH_HOST,
        sshFlags,
        signal: t.signal,
      });

      // Assert
      await assert.rejects(connected, (error) => {
        assert.ok(error instanceof ConnectionFailedError);
        assert.equal(error.host, SSH_HOST);
        assert.ok(
          error.message.includes('docker context inspect'),
          error.message,
        );
        assert.ok(
          error.message.includes(
            'context "no-such-context": context not found',
          ),
          error.message,
        );
        return true;
      });
      await sshd.connectionsEnded({ signal: t.signal });
    },
  );

  test(
    'when the SSH server refuses a connection to the engine socket, connect() rejects with a ConnectionFailedError that names the socket, the refusal and the fixes, and the SSH connection ends',
    { skip },
    async (t) => {
      // Arrange
      const { engineSocket } = ready(engine);
      await using sshd = await startEngineSshd(engineVariables(ready(engine)), [
        'AllowStreamLocalForwarding no',
      ]);
      const sshFlags = await clientFlags(sshd);

      // Act
      const connected = Docker.connect({
        clock: globalThis,
        environment: process.env,
        host: SSH_HOST,
        sshFlags,
        signal: t.signal,
      });

      // Assert
      await assert.rejects(connected, (error) => {
        assert.ok(error instanceof ConnectionFailedError);
        assert.equal(error.host, SSH_HOST);
        const missing = [
          SSH_HOST,
          engineSocket,
          'refused',
          'rootless Docker',
          '/run/user/<uid>',
          'OpenSSH server',
        ].filter((part) => !error.message.includes(part));
        assert.deepEqual(
          missing,
          [],
          `${missing.join(', ')}: ${error.message}`,
        );
        assert.ok(error.cause instanceof OpenChannelError, String(error.cause));
        assert.ok(
          error.message.includes(error.cause.description),
          `${error.cause.description}: ${error.message}`,
        );
        return true;
      });
      await sshd.connectionsEnded({ signal: t.signal });
    },
  );
});

describe('the process of a client of an ssh:// host', () => {
  test(
    'an attach in use keeps the process running until its output ends, while the client is otherwise idle',
    { skip },
    async (t) => {
      // Arrange
      await using sshd = await startEngineSshd(engineVariables(ready(engine)));
      const sshFlags = await clientFlags(sshd);
      const hostConfig = await withProcess(t.signal);
      const scenario = `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
  host: ${JSON.stringify(SSH_HOST)},
  sshFlags: ${JSON.stringify(sshFlags)},
});
const container = await docker.containers.create({
  Image: ${JSON.stringify(IMAGE)},
  Cmd: ['sh', '-c', 'sleep 1; echo late'],
  Labels: { ${JSON.stringify(TEST_LABEL)}: '' },
  HostConfig: ${JSON.stringify(hostConfig)},
});
const attached = await container.attach();
await container.start();
console.log(JSON.stringify(await attached.collect()));
`;

      // Act
      const result = await runScenario(
        scenario,
        inheritedEnvironment(),
        t.signal,
      );

      // Assert
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(lastJson(result), {
        exitCode: 0,
        stdout: 'late\n',
        stderr: '',
        output: 'late\n',
      });
    },
  );

  test(
    'an attach whose input stays open ends when its container exits, so the process exits by itself',
    { skip },
    async (t) => {
      // Arrange: the container exits at once, and the attach keeps its input
      // open, as a lease or a lock claim does.
      await using sshd = await startEngineSshd(engineVariables(ready(engine)));
      const sshFlags = await clientFlags(sshd);
      const hostConfig = await withProcess(t.signal);
      const scenario = `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({
  clock: globalThis,
  environment: process.env,
  host: ${JSON.stringify(SSH_HOST)},
  sshFlags: ${JSON.stringify(sshFlags)},
});
const container = await docker.containers.create({
  Image: ${JSON.stringify(IMAGE)},
  Cmd: ['true'],
  OpenStdin: true,
  StdinOnce: true,
  AttachStdin: true,
  Labels: { ${JSON.stringify(TEST_LABEL)}: '' },
  HostConfig: ${JSON.stringify(hostConfig)},
});
const attach = await container.attach({ stdin: true });
await container.start();
console.log(JSON.stringify({ exitCode: await attach.exitCode }));
`;

      // Act
      const result = await runScenario(
        scenario,
        inheritedEnvironment(),
        t.signal,
      );

      // Assert
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(lastJson(result), { exitCode: 0 });
    },
  );
});

describe('an ssh:// host that names the engine socket', () => {
  test(
    'a path in the ssh:// host is the engine socket on the host, as in the Docker CLI: connect() reaches the engine with no docker CLI on the host, and the same host without the path cannot',
    { skip },
    async (t) => {
      // Arrange: the sessions of this sshd find no docker CLI, so a lookup of
      // the engine socket on the host fails. Their PATH is a directory that
      // does not exist: /usr/bin holds the docker CLI on a Linux runner.
      const { engineSocket } = ready(engine);
      await using sshd = await startEngineSshd({
        PATH: '/nonexistent',
        DOCKER_HOST: `unix://${engineSocket}`,
      });
      const sshFlags = await clientFlags(sshd);
      const connect = async (host: string): Promise<Docker> =>
        Docker.connect({
          clock: globalThis,
          environment: process.env,
          host,
          sshFlags,
          signal: t.signal,
        });

      // Act
      await using named = await connect(`${SSH_HOST}${engineSocket}`);
      const info = await named.info({ signal: t.signal });
      const unnamed = connect(SSH_HOST);

      // Assert
      assert.equal(typeof info.ServerVersion, 'string');
      await assert.rejects(unnamed, ConnectionFailedError);
    },
  );
});
