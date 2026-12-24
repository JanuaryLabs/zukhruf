import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { Socket, connect, createServer } from 'node:net';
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

/**
 * A port on 127.0.0.1 where nothing listens until it is disposed: a connect to
 * it is refused. It is the local port of an open client connection, so the
 * kernel gives it to no listener on port 0, such as the sshd of another test.
 * Without the localAddress, Linux can also give the port to the connect under
 * test as its source port, and that connect then reaches itself.
 */
async function closedPort(): Promise<
  { readonly port: number } & AsyncDisposable
> {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(createServer());
  const accepted: Promise<unknown[]> = once(server, 'connection');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('the server has no port');
  const client = connect({
    port: address.port,
    host: '127.0.0.1',
    localAddress: '127.0.0.1',
  });
  resources.defer(() => {
    client.destroy();
  });
  await once(client, 'connect');
  const [peer] = await accepted;
  if (!(peer instanceof Socket)) throw new Error('the server got no socket');
  resources.defer(() => {
    peer.destroy();
  });
  const port = client.localPort;
  if (port === undefined) throw new Error('the client has no local port');
  const holder = resources.move();
  return { port, [Symbol.asyncDispose]: () => holder.disposeAsync() };
}

/** A Node process that runs `body` with `DockerHost` in scope. */
function nodeWithHost(body: string) {
  const source = `
    import { DockerHost } from ${JSON.stringify(new URL('./host.ts', import.meta.url).href)};
    ${body}
  `;
  return ['--no-warnings', '--input-type=module', '--eval', source];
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
  'a shell on an engine host that does not answer rejects with the error of the connect',
  { skip: noSshd },
  async () => {
    // Arrange: the config names a port where nothing listens.
    await using sshd = await startSshd();
    await using closed = await closedPort();
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd, closed.port),
    });

    // Act
    const shell = host.shell('echo unreachable');

    // Assert
    await assert.rejects(shell, { code: 'ECONNREFUSED' });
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
  'shell gives the stdout of a script that reads its input on stdin, with the last newline',
  { skip: noSshd },
  async () => {
    // Arrange
    await using sshd = await startSshd();
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });

    // Act
    const { stdout } = await host.shell('cat', 'first line\nsecond line\n');

    // Assert
    assert.equal(stdout, 'first line\nsecond line\n');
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

test(
  'a shell keeps its process alive until the script ends, and the idle connection then lets the process exit',
  { skip: noSshd },
  async (t) => {
    // Arrange
    await using sshd = await startSshd();
    const environment = await reaching(sshd);

    // Act: nothing but the shell keeps the process alive.
    const shell = await new Command(
      process.execPath,
      nodeWithHost(`
        const host = new DockerHost(${JSON.stringify(ENGINE_HOST)}, { environment: ${JSON.stringify(environment)} });
        void host.shell('sleep 1; echo done').then(({ stdout }) => process.stdout.write(stdout));
      `),
      { name: 'shell', env: process.env, clock: globalThis },
    ).run({ signal: t.signal });
    if (shell.exitCode !== 0) throw new ExitError('shell', shell);

    // Assert: the output came, and the process ended by itself.
    assert.equal(shell.stdout, 'done\n');
  },
);

test(
  'a DockerHost of an ssh:// endpoint whose path names the engine socket opens its SSH connection to the host without the path, and its shell runs there',
  { skip: noSshd },
  async () => {
    // Arrange: OpenSSH takes no path in an ssh:// destination.
    await using sshd = await startSshd();
    const host = new DockerHost(`${ENGINE_HOST}/var/run/docker.sock`, {
      environment: await reaching(sshd),
    });

    // Act
    const { stdout } = await host.shell('echo ran');

    // Assert
    assert.equal(stdout, 'ran\n');
  },
);
