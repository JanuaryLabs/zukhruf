import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';

import { quote } from 'shlex';

import { Command, ExitError } from '@zukhruf/process';

import { ConnectionFailedError, Docker, DockerError } from './index.ts';
import { IMAGE, TEST_LABEL, connect, containerBody } from './testing/engine.ts';
import { localEngineSocket } from './testing/local-engine.ts';
import { type Sshd, startSshd } from './testing/sshd.ts';

/** The directory of the real docker CLI, or undefined when the PATH has none. */
async function dockerCliDirectory(): Promise<string | undefined> {
  const found = await new Command('sh', ['-c', 'command -v docker'], {
    env: process.env,
    clock: globalThis,
  }).run();
  // `command -v` exits with 1 when it finds no docker.
  if (found.exitCode === 1) return undefined;
  if (found.exitCode !== 0) throw new ExitError('command -v docker', found);
  return dirname(await realpath(found.stdout.trim()));
}

const noSshd = process.platform === 'win32' ? 'Windows has no sshd' : false;
const engineSocket =
  noSshd === false ? await localEngineSocket(process.env) : undefined;
const dockerCli = noSshd === false ? await dockerCliDirectory() : undefined;
const skip =
  noSshd !== false
    ? noSshd
    : engineSocket === undefined
      ? 'the selected engine is not a local unix:// engine that sshd can reach'
      : dockerCli === undefined
        ? 'the PATH has no docker CLI for the sessions of sshd'
        : false;

/** The Host of the ssh_config of each test. */
const ALIAS = 'engine';
const HOST = `ssh://${ALIAS}`;

/**
 * A real OpenSSH server whose sessions reach the local engine: the docker CLI
 * of a session finds the engine socket through DOCKER_HOST.
 *
 * sshd runs each command through the user's login shell as `$SHELL -c`, and
 * that shell's startup can export its own variables, as NixOS's /etc/zshenv
 * exports DOCKER_HOST, over what SetEnv gave. So a ForceCommand runs the
 * command with `env -i` and only these variables (sshd_config(5)
 * ForceCommand, SSH_ORIGINAL_COMMAND).
 */
async function startEngineSshd(): Promise<Sshd> {
  const assignments = [
    `PATH=${String(dockerCli)}:/usr/bin:/bin`,
    `DOCKER_HOST=unix://${String(engineSocket)}`,
  ]
    .map((assignment) => quote(assignment))
    .join(' ');
  return startSshd({
    config: [
      `ForceCommand exec env -i ${assignments} /bin/sh -c "$SSH_ORIGINAL_COMMAND"`,
    ],
  });
}

/**
 * Writes an ssh_config with the Host ALIAS for `sshd`, and its known hosts
 * file, into the directory of `sshd`, and returns the path of the config.
 */
async function sshConfig(
  sshd: Sshd,
  options: {
    readonly port?: number;
    readonly identityFile?: string;
    readonly knownHosts?: string;
  } = {},
): Promise<string> {
  const knownHosts = join(sshd.directory, 'known_hosts');
  await writeFile(
    knownHosts,
    options.knownHosts ?? `[127.0.0.1]:${sshd.port} ${sshd.hostPublicKey}\n`,
  );
  const file = join(sshd.directory, 'ssh_config');
  await writeFile(
    file,
    [
      `Host ${ALIAS}`,
      '  HostName 127.0.0.1',
      `  Port ${options.port ?? sshd.port}`,
      `  User ${userInfo().username}`,
      `  IdentityFile ${options.identityFile ?? sshd.userKey}`,
      '  IdentitiesOnly yes',
      '  IdentityAgent none',
      `  UserKnownHostsFile ${knownHosts}`,
      '  GlobalKnownHostsFile /dev/null',
      '  StrictHostKeyChecking yes',
      '',
    ].join('\n'),
  );
  return file;
}

function connectOverSsh(
  sshFlags: readonly string[],
  signal: AbortSignal,
): Promise<Docker> {
  return Docker.connect({
    clock: globalThis,
    environment: process.env,
    host: HOST,
    sshFlags,
    signal,
  });
}

describe('the connections to an ssh:// host', () => {
  test(
    'stdin of an attach reaches the main process, its stdout comes back with the exit code, and logs() gives the same output',
    { skip },
    async (t) => {
      // Arrange
      await using sshd = await startEngineSshd();
      await using docker = await connectOverSsh(
        ['-F', await sshConfig(sshd)],
        t.signal,
      );
      // Without AutoRemove, which removes the logs with the container.
      await using container = await docker.containers.create(
        await containerBody(t.signal, {
          Cmd: ['cat'],
          OpenStdin: true,
          StdinOnce: true,
          HostConfig: { AutoRemove: false },
        }),
        { signal: t.signal },
      );
      const attached = await container.attach({
        stdin: true,
        signal: t.signal,
      });
      await container.start({ signal: t.signal });
      assert.ok(attached.stdin);
      const input = attached.stdin.getWriter();

      // Act
      await input.write(new TextEncoder().encode('in\n'));
      await input.close();
      const result = await attached.collect();
      const logs = await container.logs({ signal: t.signal });

      // Assert
      assert.deepEqual(result, {
        exitCode: 0,
        stdout: 'in\n',
        stderr: '',
        output: 'in\n',
      });
      assert.deepEqual(logs, { stdout: 'in\n', stderr: '', output: 'in\n' });
    },
  );

  test(
    'disposal closes every connection, idle or with an open events() stream: each connection of sshd ends',
    { skip },
    async (t) => {
      // Arrange
      await using local = await connect(IMAGE, t.signal);
      await using sshd = await startEngineSshd();
      const docker = await connectOverSsh(
        ['-F', await sshConfig(sshd)],
        t.signal,
      );
      await Promise.all([
        docker.info({ signal: t.signal }),
        docker.info({ signal: t.signal }),
      ]);
      const run = randomUUID();
      const stream = docker.events({
        since: 1,
        filters: { label: [`${TEST_LABEL}=${run}`], event: ['create'] },
        signal: t.signal,
      });
      const events = stream[Symbol.asyncIterator]();
      // Asked for before the create: the engine keeps only its last 256 events.
      const first = events.next();
      // The disposal of the client is the act, so another client removes the container.
      await using container = await local.containers.create(
        await containerBody(t.signal, { Labels: { [TEST_LABEL]: run } }),
        { signal: t.signal },
      );
      await container.start();
      await first;
      const next = assert.rejects(events.next(), (error) => {
        assert.ok(error instanceof DockerError);
        assert.match(error.message, /disposed/);
        return true;
      });

      // Act
      await docker[Symbol.asyncDispose]();

      // Assert
      await next;
      await sshd.connectionsEnded({ signal: t.signal });
    },
  );

  test(
    'with a keepalive in sshFlags, a call to a machine that stops answering rejects with the ConnectionFailedError of a connection that failed after it opened',
    { skip },
    async (t) => {
      // Arrange
      await using sshd = await startEngineSshd();
      await using docker = await connectOverSsh(
        [
          '-F',
          await sshConfig(sshd),
          '-o',
          'ServerAliveInterval=1',
          '-o',
          'ServerAliveCountMax=1',
        ],
        t.signal,
      );
      sshd.kill('SIGSTOP');

      // Act
      const info = docker.info({ signal: t.signal });

      // Assert
      await assert.rejects(info, (error) => {
        assert.ok(error instanceof ConnectionFailedError);
        assert.equal(
          error.message,
          `Error during the connection to the engine at ${HOST}.`,
        );
        return true;
      });
    },
  );
});
