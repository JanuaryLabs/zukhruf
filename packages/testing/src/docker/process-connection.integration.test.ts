import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { quote } from 'shlex';

import type { Container } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError, ProcessEndedError } from '@zukhruf/process';

import { waitFor } from '../async/index.ts';
import { docker } from '../testing/engine-client.ts';
import { DockerTestbed, forLogMessage } from './index.ts';

// The sshd and the test containers of the programs run this image.
if ((await docker.images.inspect('alpine:latest')) === undefined)
  await docker.images.pull('alpine:latest');

const noShell =
  process.platform === 'win32'
    ? 'Windows has no sh for the ssh that reads the config of the test'
    : false;

/** An OpenSSH server that logs each login and lets a client connect to the engine socket at /var/run/docker.sock: Alpine's sshd_config sets AllowTcpForwarding no, which also denies that connect. */
const loginLoggingSshd = [
  'apk add --no-cache openssh-server > /dev/null',
  'ssh-keygen -A > /dev/null',
  'mkdir -p /root/.ssh',
  'printf "%s\\n" "$KEY" > /root/.ssh/authorized_keys',
  'exec /usr/sbin/sshd -D -e -o AllowTcpForwarding=yes -o AllowStreamLocalForwarding=yes -o PermitRootLogin=prohibit-password',
].join(' && ');

/** An SSH engine host for one test, and the environment of a process that reaches it. */
interface SshEngineHost extends AsyncDisposable {
  /** DOCKER_HOST is the engine through the server, as the Host `engine` of an ssh_config that the PATH's ssh reads. */
  readonly environment: NodeJS.ProcessEnv;
  /** The SSH connections that the server accepted so far. */
  logins(signal: AbortSignal): Promise<number>;
}

/** Runs `command` with `args` on this machine, and rejects when it fails. */
async function run(command: string, args: string[]): Promise<string> {
  const result = await new Command(command, args, {
    env: process.env,
    clock: globalThis,
  }).run();
  if (result.exitCode !== 0) throw new ExitError(command, result);
  return result.stdout;
}

/**
 * The logins in the log of sshd, the main process of `container`. A line
 * reaches the log of the engine some milliseconds after sshd wrote it, so this
 * writes a mark behind the lines of sshd, on the same pipe, and reads the log
 * until it has the mark (#9823).
 */
async function acceptedLogins(
  container: Container,
  signal: AbortSignal,
): Promise<number> {
  const mark = `mark ${randomUUID()}`;
  const written = await container.exec({
    Cmd: ['sh', '-c', `echo '${mark}' > /proc/1/fd/2`],
  });
  assert.equal(written.exitCode, 0, written.stderr);
  return waitFor(
    async () => {
      const [before, after] = (await container.logs()).output.split(mark);
      if (before === undefined || after === undefined)
        throw new Error('the logs do not have the mark');
      return before.match(/Accepted publickey/g)?.length ?? 0;
    },
    { signal },
  );
}

/**
 * An OpenSSH server in a container of this process's engine, which reaches
 * that engine at /var/run/docker.sock, so it is an SSH host of that engine.
 * `config` adds lines to the Host `engine` of the ssh_config of the
 * environment, such as a ControlPath.
 */
async function sshEngineHost(
  config: readonly string[] = [],
): Promise<SshEngineHost> {
  await using owned = new AsyncDisposableStack();
  const directory = owned.use(
    await new TemporaryFiles().directory('zukhruf-engine-host-'),
  );
  const key = join(directory.path, 'id_ed25519');
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const server = owned.use(
    await new DockerTestbed({ environment: process.env }).serve(
      {
        Image: 'alpine:latest',
        Entrypoint: ['sh', '-c', loginLoggingSshd],
        Env: [`KEY=${(await readFile(`${key}.pub`, 'utf8')).trim()}`],
        HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] },
      },
      {
        internalPort: 22,
        wait: { until: forLogMessage('Server listening'), timeout: 120_000 },
      },
    ),
  );
  const hostKey = await server.container.exec({
    Cmd: ['cat', '/etc/ssh/ssh_host_ed25519_key.pub'],
  });
  const knownHosts = join(directory.path, 'known_hosts');
  await writeFile(
    knownHosts,
    `[${server.host}]:${server.port} ${hostKey.stdout.trim()}\n`,
  );
  const sshConfig = join(directory.path, 'ssh_config');
  await writeFile(
    sshConfig,
    [
      'Host engine',
      `  HostName ${server.host}`,
      `  Port ${server.port}`,
      '  User root',
      `  IdentityFile ${key}`,
      '  IdentitiesOnly yes',
      '  IdentityAgent none',
      `  UserKnownHostsFile ${knownHosts}`,
      '  GlobalKnownHostsFile /dev/null',
      '  StrictHostKeyChecking yes',
      ...config.map((line) => `  ${line}`),
      '',
    ].join('\n'),
  );
  const bin = join(directory.path, 'bin');
  await mkdir(bin);
  const ssh = (await run('sh', ['-c', 'command -v ssh'])).trim();
  await writeFile(
    join(bin, 'ssh'),
    `#!/bin/sh\nexec ${quote(ssh)} -F ${quote(sshConfig)} "$@"\n`,
    { mode: 0o755 },
  );
  const removal = owned.move();
  return {
    environment: {
      ...process.env,
      DOCKER_HOST: 'ssh://engine/var/run/docker.sock',
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    },
    logins: (signal) => acceptedLogins(server.container, signal),
    [Symbol.asyncDispose]: () => removal.disposeAsync(),
  };
}

/**
 * A Node process with `environment`, which runs `body` with `Docker` and
 * `DockerTestbed` in scope, then prints `done` and lives until it is killed.
 */
async function nodeProgram(
  body: string,
  environment: NodeJS.ProcessEnv,
): Promise<AsyncDisposable> {
  const child = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
        import { DockerTestbed } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
        ${body}
        console.log('done');
        setInterval(() => {}, 60_000);
      `,
    ],
    {
      name: 'the program',
      env: environment,
      clock: globalThis,
    },
  ).start({ stderr: 'inherit' });
  const killed = async () => {
    child.signal('SIGKILL');
    await child.ended;
  };
  try {
    const first = await child.lines()[Symbol.asyncIterator]().next();
    if (first.done === true)
      throw new ProcessEndedError(
        child.name,
        await child.ended,
        // Its stderr is the stderr of this test, so the error holds none.
        '',
        'it printed done',
      );
    assert.equal(first.value, 'done');
  } catch (error) {
    await killed();
    throw error;
  }
  return { [Symbol.asyncDispose]: killed };
}

test(
  'a test process reaches an SSH engine over one SSH connection, however many testbeds it opens, and SqlServer.emulation() uses it too',
  { skip: noShell },
  async (t) => {
    // Arrange
    await using host = await sshEngineHost();

    // Act
    await using _program = await nodeProgram(
      `
        const { SqlServer } = await import(${JSON.stringify(new URL('../databases/sqlserver.ts', import.meta.url).href)});
        await Promise.all([1, 2, 3].map(async () => {
          const testbed = new DockerTestbed({ environment: process.env });
          await testbed.start({ Image: 'alpine:latest', Cmd: ['sleep', '3600'] });
          await (await testbed.client()).info();
        }));
        await SqlServer.emulation({ environment: process.env });
      `,
      host.environment,
    );

    // Assert
    assert.equal(await host.logins(t.signal), 1);
  },
);

test(
  'a test process runs the shells of the host directories of its testbeds over one more SSH connection',
  { skip: noShell },
  async (t) => {
    // Arrange
    await using host = await sshEngineHost();

    // Act: each directory goes with its disposal, before the program is killed,
    // so that no reaper deletes a folder on the engine of this machine.
    await using _program = await nodeProgram(
      `
        await Promise.all([1, 2, 3].map(async () => {
          await using directory = await new DockerTestbed({ environment: process.env }).directory();
          await directory.writeFile('file.txt', 'written');
        }));
      `,
      host.environment,
    );

    // Assert
    assert.equal(await host.logins(t.signal), 2);
  },
);

test(
  'a test process connects to an SSH engine on its own, not through the control master that another process hosts at the ControlPath of its config',
  { skip: noShell },
  async (t) => {
    // Arrange: a socket path must fit sun_path, 104 bytes on macOS.
    await using sockets = await new TemporaryFiles().directory('zukhruf-cm-', {
      parent: '/tmp',
    });
    const controlPath = join(sockets.path, 'm');
    await using host = await sshEngineHost([
      'ControlMaster auto',
      `ControlPath ${controlPath}`,
    ]);
    await using _master = await nodeProgram(
      `
        const docker = await Docker.connect({ clock: globalThis, environment: process.env });
        await docker.info();
      `,
      host.environment,
    );
    const hosted = (await stat(`${controlPath}.zukhruf`)).isSocket();
    const loginsOfTheMaster = await host.logins(t.signal);

    // Act
    await using _program = await nodeProgram(
      `
        const testbed = new DockerTestbed({ environment: process.env });
        await testbed.start({ Image: 'alpine:latest', Cmd: ['sleep', '3600'] });
        await (await testbed.client()).info();
      `,
      host.environment,
    );

    // Assert
    assert.equal(hosted, true);
    assert.equal(loginsOfTheMaster, 1);
    assert.equal(await host.logins(t.signal), 2);
  },
);

test('the client that a testbed lends has no disposal, so no borrower ends the client that every testbed of the process shares', () => {
  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  const illegal = [
    async (testbed: DockerTestbed) => {
      const client = await testbed.client();
      // @ts-expect-error The process's client of the engine has no Symbol.asyncDispose.
      const asyncDispose: keyof typeof client = Symbol.asyncDispose;
      // @ts-expect-error Nor has it Symbol.dispose, which await using also takes.
      const dispose: keyof typeof client = Symbol.dispose;
      return [asyncDispose, dispose];
    },
  ];

  assert.equal(illegal.length, 1);
});
