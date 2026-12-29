import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { quote } from 'shlex';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';
import { ExitError as SshExitError } from '@zukhruf/ssh';
import type { Environment } from '@zukhruf/ssh/config';

import { type Sshd, startSshd } from '../testing/sshd.ts';
import { DockerHost, engineHost } from './host.ts';

/** The path of `command` on this machine, as `command -v` of sh gives it. */
async function which(command: string): Promise<string> {
  const found = await new Command('sh', ['-c', `command -v ${command}`], {
    env: process.env,
    clock: globalThis,
  }).run();
  if (found.exitCode !== 0) throw new ExitError(`command -v ${command}`, found);
  return found.stdout.trim();
}

const noSshd = process.platform === 'win32' ? 'Windows has no sshd' : false;

/** The real ssh of this machine, which `ssh -G` runs. */
const realSsh = noSshd === false ? await which('ssh') : '';

/** The engine host of the tests: the `Host` of the ssh_config that `reaching` writes. */
const ENGINE_HOST = 'ssh://engine';

/**
 * The environment of a process whose OpenSSH reaches `sshd` as the Host
 * `engine`, through `port`. OpenSSH reads the user's config from the home of
 * the passwd entry, not from HOME, so no variable names a config: the PATH
 * gives an `ssh` that runs the real one with -F. Only `ssh -G` runs it.
 */
async function reaching(
  sshd: Pick<Sshd, 'port' | 'directory' | 'hostPublicKey' | 'userKey'>,
  port = sshd.port,
): Promise<Environment> {
  const knownHosts = join(sshd.directory, 'known_hosts');
  await writeFile(
    knownHosts,
    `[127.0.0.1]:${sshd.port} ${sshd.hostPublicKey}\n`,
  );
  const config = join(sshd.directory, 'ssh_config');
  await writeFile(
    config,
    [
      `Host ${new URL(ENGINE_HOST).hostname}`,
      '  HostName 127.0.0.1',
      `  Port ${port}`,
      `  User ${userInfo().username}`,
      `  IdentityFile ${sshd.userKey}`,
      '  IdentitiesOnly yes',
      '  IdentityAgent none',
      `  UserKnownHostsFile ${knownHosts}`,
      '  GlobalKnownHostsFile /dev/null',
      '  StrictHostKeyChecking yes',
      '',
    ].join('\n'),
  );
  const bin = join(sshd.directory, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, 'ssh'),
    `#!/bin/sh\nexec ${quote(realSsh)} -F ${quote(config)} "$@"\n`,
    { mode: 0o755 },
  );
  return { PATH: `${bin}:/usr/bin:/bin` };
}

test(
  'the address of an ssh:// engine host is the address of the HostName that OpenSSH connects to for that host, not of the host name of the endpoint',
  { skip: noSshd },
  async () => {
    // Arrange: the Host of the endpoint is an alias, whose HostName is an
    // address of TEST-NET-1 (RFC 5737); no connection is made to it.
    await using directory = await new TemporaryFiles().directory('ssh-alias-');
    const config = join(directory.path, 'ssh_config');
    await writeFile(
      config,
      `Host ${new URL(ENGINE_HOST).hostname}\n  HostName 192.0.2.10\n`,
    );
    const bin = join(directory.path, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'ssh'),
      `#!/bin/sh\nexec ${quote(realSsh)} -F ${quote(config)} "$@"\n`,
      { mode: 0o755 },
    );

    // Act
    const { address } = await engineHost(`${ENGINE_HOST}/var/run/docker.sock`, {
      PATH: `${bin}:/usr/bin:/bin`,
    });

    // Assert
    assert.equal(address, '192.0.2.10');
  },
);

test(
  'a script that exits with a status other than 0 rejects shell with what it printed on stderr',
  { skip: noSshd },
  async () => {
    // Arrange
    await using sshd = await startSshd();
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });

    // Act
    const shell = host.shell("echo 'no such fixture' >&2; exit 3");

    // Assert
    await assert.rejects(shell, (error: Error) => {
      assert.match(error.message, /: no such fixture$/);
      assert.ok(error.cause instanceof SshExitError);
      assert.deepEqual(error.cause.exit, { kind: 'status', exitStatus: 3 });
      return true;
    });
  },
);

test(
  'after its SSH connection was lost, the next shell of the host opens a new one',
  { skip: noSshd },
  async () => {
    // Arrange: the host's connection is lost while a shell runs on it.
    await using sshd = await startSshd();
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });
    await host.shell('true');
    const cut = assert.rejects(host.shell('sleep 30'), {
      name: 'ExitMissingError',
    });
    sshd.kill('SIGKILL');
    await cut;

    // Act
    const { stdout } = await host.shell('echo again');

    // Assert
    assert.equal(stdout, 'again\n');
  },
);
