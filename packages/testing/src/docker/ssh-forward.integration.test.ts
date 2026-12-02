import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { type Socket, connect, createServer } from 'node:net';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';
import {
  type IncomingChannel,
  PrivateKey,
  ServerConn,
  ExitError as SshExitError,
} from '@zukhruf/ssh';
import type { Environment } from '@zukhruf/ssh/config';

import { waitFor } from '../async/wait-for.ts';
import { engine } from '../testing/current-engine.ts';
import { docker } from '../testing/engine-client.ts';
import {
  library,
  runEnvironment,
  runnerArgs,
} from '../testing/global-setup-run.ts';
import { type Sshd, startSshd } from '../testing/sshd.ts';
import { DockerHost, quote } from './host.ts';
import { reaperName } from './reaper.ts';
import { TEST_RUN_ID } from './run-records.ts';
import type { ServiceContainer } from './service-container.ts';
import { DockerTestbed } from './testbed.ts';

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
const noEngine =
  noSshd ||
  (engine.startsWith('unix://')
    ? false
    : `the echo container's port is on this machine only for a local unix:// engine, not ${engine}`);

/** The real ssh of this machine, which `ssh -G` runs. */
const realSsh = noSshd ? '' : await which('ssh');

/** The directory of the docker CLI of this machine, for the PATH of the sessions of an engine host. */
const dockerCli = noEngine
  ? ''
  : dirname(await realpath(await which('docker')));

/** The engine host of the tests: the `Host` of the ssh_config that `reaching` writes. */
const ENGINE_HOST = 'ssh://engine';

const testbed = new DockerTestbed({ environment: process.env });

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

/** A port on 127.0.0.1 where nothing listens: a connect to it is refused. */
async function closedPort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  server.close();
  await once(server, 'close');
  return address.port;
}

async function text(stream: Readable): Promise<string> {
  const chunks = await Array.fromAsync(stream, (chunk) => Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/** Sends `message` to 127.0.0.1:`port`, ends the input, and reads the answer to its end. */
async function echo(port: number, message: string): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  socket.end(message);
  return text(socket);
}

/**
 * A container on the local engine whose port 80 echoes each connection: busybox nc runs cat for each one.
 * Its readiness wait ends at `signal`, the limit of the test, or when the container exits.
 */
function echoService(signal: AbortSignal): Promise<ServiceContainer> {
  return testbed.serve(
    { Image: 'alpine:latest', Cmd: ['nc', '-lk', '-p', '80', '-e', 'cat'] },
    {
      internalPort: 80,
      wait: {
        until: (service, exited) =>
          waitFor(
            async () => assert.equal(await echo(service.port, 'up'), 'up'),
            { signal: AbortSignal.any([signal, exited]) },
          ),
        timeout: 60_000,
      },
    },
  );
}

/** An open connection to 127.0.0.1:`port` that has had an answer, so its channel is open at the far end. */
async function openConnection(port: number): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  socket.write('ping');
  const [answer]: unknown[] = await once(socket, 'data');
  assert.equal(String(answer), 'ping');
  return socket;
}

/** A Node process that runs `body` with `DockerHost` in scope. */
function nodeWithHost(body: string) {
  const source = `
    import { connect } from 'node:net';
    import { DockerHost } from ${JSON.stringify(new URL('./host.ts', import.meta.url).href)};
    ${body}
  `;
  return ['--no-warnings', '--input-type=module', '--eval', source];
}

test(
  'a lost SSH connection ends the open connections of a forward, and close rejects with the loss',
  { skip: noEngine },
  async (t) => {
    // Arrange: a connection through the forward has had its answer.
    await using sshd = await startSshd();
    await using service = await echoService(t.signal);
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });
    const forward = await host.forward(service.port);
    const socket = await openConnection(forward.port);
    const ended = once(socket, 'close');

    // Act: the engine host ends every SSH connection.
    sshd.kill('SIGKILL');
    await ended;

    // Assert
    await assert.rejects(forward.close(), {
      message: 'Docker SSH forwarding was lost: ssh: the connection was lost',
    });
  },
);

test(
  'a forward to an engine host that does not answer rejects with the error of the connect',
  { skip: noSshd },
  async () => {
    // Arrange: the config names a port where nothing listens.
    await using sshd = await startSshd();
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd, await closedPort()),
    });

    // Act
    const forward = host.forward(80);

    // Assert
    await assert.rejects(forward, { code: 'ECONNREFUSED' });
  },
);

test(
  'a connection to a port where nothing listens on the engine host ends, and is no loss of the forward: close resolves',
  { skip: noSshd },
  async () => {
    // Arrange: a readiness probe connects before its server listens.
    await using sshd = await startSshd();
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });
    const forward = await host.forward(await closedPort());
    const socket = connect(forward.port, '127.0.0.1');
    socket.on('error', () => {});

    // Act
    await once(socket, 'close');

    // Assert
    await forward.close();
  },
);

test(
  'a client that resets its connection, while its channel opens or after its answer, ends only that connection: the process gets no error, the forward carries the next connection, and close resolves',
  { skip: noEngine },
  async (t) => {
    // Arrange
    await using sshd = await startSshd();
    await using service = await echoService(t.signal);
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });
    const forward = await host.forward(service.port);

    // Act: one client resets before its channel is open, another after its answer.
    const early = connect(forward.port, '127.0.0.1');
    await once(early, 'connect');
    early.resetAndDestroy();
    const answered = await openConnection(forward.port);
    answered.resetAndDestroy();

    // Assert: an error of either connection would fail this test as an uncaught exception.
    assert.equal(
      await echo(forward.port, 'after two resets'),
      'after two resets',
    );
    await forward.close();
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
  'a process killed while its forward carries a connection leaves no process of the connection on the engine host',
  { skip: noEngine },
  async (t) => {
    // Arrange: a process holds a forward with a connection through it.
    await using sshd = await startSshd();
    await using service = await echoService(t.signal);
    const environment = await reaching(sshd);
    await using child = await new Command(
      process.execPath,
      nodeWithHost(`
        const host = new DockerHost(${JSON.stringify(ENGINE_HOST)}, { environment: ${JSON.stringify(environment)} });
        const forward = await host.forward(${service.port});
        const socket = connect(forward.port, '127.0.0.1');
        socket.write('ping');
        socket.once('data', () => console.log('carrying'));
      `),
      { name: 'forward holder', env: process.env, clock: globalThis },
    ).start({ stdin: 'ignore', stderr: 'inherit', signal: t.signal });
    const { value: line } = await child.lines()[Symbol.asyncIterator]().next();
    assert.equal(line, 'carrying');

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert: each sshd of the process's connections has exited.
    await sshd.connectionsEnded({ signal: t.signal });
  },
);

test(
  'close of a forward closes its port and the connections that it carries',
  { skip: noEngine },
  async (t) => {
    // Arrange
    await using sshd = await startSshd();
    await using service = await echoService(t.signal);
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });
    const forward = await host.forward(service.port);
    const socket = await openConnection(forward.port);
    const ended = once(socket, 'close');

    // Act
    await forward.close();

    // Assert
    await ended;
    await assert.rejects(echo(forward.port, 'after close'), {
      code: 'ECONNREFUSED',
    });
  },
);

test(
  'a forward carries a connection to the port of the engine host, both ways',
  { skip: noEngine },
  async (t) => {
    // Arrange
    await using sshd = await startSshd();
    await using service = await echoService(t.signal);
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });
    const forward = await host.forward(service.port);
    try {
      // Act
      const answer = await echo(forward.port, 'through the engine host');

      // Assert
      assert.equal(answer, 'through the engine host');
    } finally {
      await forward.close();
    }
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
  { skip: noEngine },
  async (t) => {
    // Arrange: the host's connection is lost while a forward carries a connection.
    await using sshd = await startSshd();
    await using service = await echoService(t.signal);
    const host = new DockerHost(ENGINE_HOST, {
      environment: await reaching(sshd),
    });
    const forward = await host.forward(service.port);
    const socket = await openConnection(forward.port);
    const ended = once(socket, 'close');
    sshd.kill('SIGKILL');
    await ended;
    await assert.rejects(forward.close(), {
      message: /^Docker SSH forwarding was lost: /,
    });

    // Act
    const { stdout } = await host.shell('echo again');

    // Assert
    assert.equal(stdout, 'again\n');
  },
);

test(
  'a run on an ssh:// engine serves its SSH connection to its test processes: the engine at the run’s docker.sock, shells and forwards through its control master, and its teardown removes the run’s sockets',
  { skip: noEngine },
  async (t) => {
    // Arrange: an engine host whose sessions reach the local engine, and a
    // test file that uses the engine, a directory of the engine host and a
    // forwarded port.
    await using sshd = await startSshd({
      config: [`SetEnv PATH=${dockerCli}:/usr/bin:/bin DOCKER_HOST=${engine}`],
    });
    await using directory = await new TemporaryFiles().directory('ssh-run-');
    const result = join(directory.path, 'result.json');
    const file = join(directory.path, 'engine.test.ts');
    await writeFile(
      file,
      `
      import { test } from 'node:test';
      import { writeFile } from 'node:fs/promises';
      import { connect } from 'node:net';
      import { text } from 'node:stream/consumers';
      import { retryUntilReady } from ${JSON.stringify(new URL('../async/index.ts', import.meta.url).href)};
      import { DockerTestbed } from ${library};
      test('the engine of the run', async () => {
        const testbed = new DockerTestbed({ environment: process.env });
        const fixture = await testbed.directory();
        await fixture.writeFile('note.txt', 'through the master');
        const note = await fixture.readFile('note.txt');
        const service = await testbed.serve(
          { Image: 'alpine:latest', Cmd: ['nc', '-lk', '-p', '80', '-e', 'cat'] },
          {
            internalPort: 80,
            wait: { until: (service, signal) =>
              retryUntilReady(async () => {
                const socket = connect(service.port, '127.0.0.1');
                socket.end('up');
                if ((await text(socket)) !== 'up') throw new Error('not up yet');
              }, { signal }), timeout: 60_000 },
          },
        );
        await service.disconnect();
        await writeFile(${JSON.stringify(result)}, JSON.stringify({ run: process.env.${TEST_RUN_ID}, dockerHost: process.env.DOCKER_HOST, note }));
      });
      `,
    );
    const runner = new Command(process.execPath, runnerArgs(file), {
      env: {
        ...runEnvironment(join(directory.path, 'state')),
        // A selected context wins over DOCKER_HOST.
        DOCKER_CONTEXT: undefined,
        DOCKER_HOST: ENGINE_HOST,
        PATH: `${(await reaching(sshd)).PATH}:${process.env.PATH}`,
      },
      clock: globalThis,
    });

    // Act
    const ran = await runner.run({ signal: t.signal });

    // Assert
    assert.equal(ran.exitCode, 0, ran.stdout + ran.stderr);
    const { run, dockerHost, note } = JSON.parse(
      await readFile(result, 'utf8'),
    );
    assert.equal(dockerHost, `unix:///tmp/zukhruf-testing-${run}/docker.sock`);
    assert.equal(note, 'through the master');
    assert.equal(existsSync(`/tmp/zukhruf-testing-${run}`), false);
  },
);

/** The open of a forward channel: to a TCP port or to a unix socket of the engine host. */
type ForwardOpen = Exclude<IncomingChannel, { type: 'session' }>;

/**
 * An engine host that is an SSH server of this process on 127.0.0.1, with
 * the keys and the directory that `reaching` reads. Each direct-tcpip and
 * direct-streamlocal open goes to `forward`, which accepts or rejects it when
 * it likes; the server refuses every session.
 */
async function startEngineHost(forward: (open: ForwardOpen) => Promise<void>) {
  const directory = await new TemporaryFiles().directory('ssh-', {
    parent: '/tmp',
  });
  const hostKeyFile = join(directory.path, 'host_ed25519');
  const userKey = join(directory.path, 'id_ed25519');
  for (const file of [hostKeyFile, userKey]) {
    const keygen = await new Command(
      'ssh-keygen',
      ['-q', '-t', 'ed25519', '-N', '', '-f', file],
      { env: process.env, clock: globalThis },
    ).run();
    if (keygen.exitCode !== 0) throw new ExitError('ssh-keygen', keygen);
  }
  const hostKey = PrivateKey.parse(await readFile(hostKeyFile));
  const user = PrivateKey.parse(await readFile(userKey)).publicKey;
  const connections = new Set<ServerConn>();
  const server = createServer((socket) => {
    socket.on('error', () => {});
    void ServerConn.handshake(socket, {
      hostKeys: [hostKey],
      publicKey: (_user, key) => key.equals(user),
    }).then(
      async (conn) => {
        connections.add(conn);
        for await (const channel of conn.channels()) {
          if (channel.type === 'session') channel.reject();
          else void forward(channel);
        }
      },
      () => socket.destroy(),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return {
    port: address.port,
    userKey,
    hostPublicKey: (await readFile(`${hostKeyFile}.pub`, 'utf8')).trim(),
    directory: directory.path,
    async [Symbol.asyncDispose]() {
      const closed = once(server, 'close');
      server.close();
      await Promise.all([...connections].map((conn) => conn.close()));
      await closed;
      await directory[Symbol.asyncDispose]();
    },
  };
}

/** What the open asks to reach: the host:port of a direct-tcpip open, the socket path of a direct-streamlocal one. */
function target(open: ForwardOpen): string {
  return open.type === 'direct-tcpip' ? open.address : open.path;
}

/** The engine socket that `runnerOn` names in the endpoint. */
const ENGINE_SOCKET = '/var/run/docker.sock';

/** Accepts the open and sends each byte of the channel back. */
function echoOpen(open: ForwardOpen): void {
  const channel = open.accept();
  channel.on('error', () => {});
  channel.pipe(channel);
}

/** The channel opens that the run's SSH connection has in flight at once (ADR 0043). */
const OPENS_IN_FLIGHT = 32;

/** A runner of `file` on the engine host `host`, whose endpoint names the engine socket, so the global setup runs no docker there. */
async function runnerOn(
  host: Pick<Sshd, 'port' | 'directory' | 'hostPublicKey' | 'userKey'>,
  directory: string,
  file: string,
): Promise<Command> {
  return new Command(process.execPath, runnerArgs(file), {
    env: {
      ...runEnvironment(join(directory, 'state')),
      // A selected context wins over DOCKER_HOST.
      DOCKER_CONTEXT: undefined,
      DOCKER_HOST: `${ENGINE_HOST}${ENGINE_SOCKET}`,
      PATH: `${(await reaching(host)).PATH}:${process.env.PATH}`,
    },
    clock: globalThis,
  });
}

test(
  'a burst of connections at the run’s docker.sock and at a forward through its control master has at most 32 channel opens in flight on the run’s SSH connection, all told, and each connection opens while the ones before it stay open (ADR 0043)',
  { skip: noSshd },
  async (t) => {
    // Arrange: the engine host holds the opens until 32 are in flight, or
    // until the last open of the burst came, and then 100 ms more, in which
    // a 33rd would arrive; then it answers them.
    const connections = 4 * OPENS_IN_FLIGHT;
    let arrived = 0;
    const targets: string[] = [];
    let inFlight = 0;
    let most = 0;
    let full = Promise.withResolvers<void>();
    await using host = await startEngineHost(async (open) => {
      arrived++;
      targets.push(target(open));
      inFlight++;
      most = Math.max(most, inFlight);
      const round = full;
      if (inFlight >= OPENS_IN_FLIGHT || arrived === connections) {
        full = Promise.withResolvers<void>();
        round.resolve();
      }
      await round.promise;
      await setTimeout(100);
      inFlight--;
      echoOpen(open);
    });
    await using directory = await new TemporaryFiles().directory('ssh-run-');
    const result = join(directory.path, 'result.json');
    const file = join(directory.path, 'burst.test.ts');
    await writeFile(
      file,
      `
      import { test } from 'node:test';
      import { once } from 'node:events';
      import { writeFile } from 'node:fs/promises';
      import { connect } from 'node:net';
      import { DockerHost } from ${JSON.stringify(new URL('./host.ts', import.meta.url).href)};
      import { servedConnection } from ${JSON.stringify(new URL('./run-records.ts', import.meta.url).href)};
      test('a burst', async () => {
        const served = await servedConnection(process.env.DOCKER_HOST);
        const host = new DockerHost(served.endpoint, { master: served.master });
        const forward = await host.forward(5432);
        const path = new URL(process.env.DOCKER_HOST).pathname;
        const sockets = [
          ...Array.from({ length: ${connections / 2} }, () => connect(path)),
          ...Array.from({ length: ${connections / 2} }, () => connect(forward.port, '127.0.0.1')),
        ];
        try {
          const answers = await Promise.all(sockets.map(async (socket) => {
            socket.write('ping');
            const [answer] = await once(socket, 'data');
            return String(answer);
          }));
          await writeFile(${JSON.stringify(result)}, JSON.stringify(answers));
        } finally {
          for (const socket of sockets) socket.destroy();
          await forward.close();
        }
      });
      `,
    );
    const runner = await runnerOn(host, directory.path, file);

    // Act
    const ran = await runner.run({ signal: t.signal });

    // Assert
    assert.equal(ran.exitCode, 0, ran.stdout + ran.stderr);
    assert.deepEqual(
      JSON.parse(await readFile(result, 'utf8')),
      Array.from({ length: connections }, () => 'ping'),
    );
    assert.deepEqual(targets.toSorted(), [
      ...Array.from({ length: connections / 2 }, () => ENGINE_SOCKET),
      ...Array.from({ length: connections / 2 }, () => '127.0.0.1:5432'),
    ]);
    assert.equal(most, OPENS_IN_FLIGHT);
  },
);

test(
  'a connection at the run’s docker.sock whose channel open fails is closed, and the next waiting connection opens in its place (ADR 0043)',
  { skip: noSshd },
  async (t) => {
    // Arrange: the engine host rejects the first 32 opens, a full set of
    // permits, and echoes on each later one.
    const targets: string[] = [];
    await using host = await startEngineHost(async (open) => {
      targets.push(target(open));
      if (targets.length <= OPENS_IN_FLIGHT) open.reject();
      else echoOpen(open);
    });
    await using directory = await new TemporaryFiles().directory('ssh-run-');
    const result = join(directory.path, 'result.json');
    const file = join(directory.path, 'refused.test.ts');
    await writeFile(
      file,
      `
      import { test } from 'node:test';
      import { writeFile } from 'node:fs/promises';
      import { connect } from 'node:net';
      test('refused opens', async () => {
        const path = new URL(process.env.DOCKER_HOST).pathname;
        const sockets = Array.from({ length: ${2 * OPENS_IN_FLIGHT} }, () => connect(path));
        try {
          const outcomes = await Promise.all(sockets.map((socket) => {
            // A write that comes after the close fails with EPIPE, an
            // 'error' before the 'close'; either way the socket is closed.
            socket.on('error', () => {});
            socket.write('ping');
            return new Promise((resolve) => {
              socket.once('data', (data) => resolve(String(data)));
              socket.once('close', () => resolve('closed'));
            });
          }));
          await writeFile(${JSON.stringify(result)}, JSON.stringify(outcomes.toSorted()));
        } finally {
          for (const socket of sockets) socket.destroy();
        }
      });
      `,
    );
    const runner = await runnerOn(host, directory.path, file);

    // Act
    const ran = await runner.run({ signal: t.signal });

    // Assert
    assert.equal(ran.exitCode, 0, ran.stdout + ran.stderr);
    assert.deepEqual(JSON.parse(await readFile(result, 'utf8')), [
      ...Array.from({ length: OPENS_IN_FLIGHT }, () => 'closed'),
      ...Array.from({ length: OPENS_IN_FLIGHT }, () => 'ping'),
    ]);
    assert.deepEqual(
      targets,
      Array.from({ length: 2 * OPENS_IN_FLIGHT }, () => ENGINE_SOCKET),
    );
  },
);

/** This package's Docker global setup, as source text for the global setup of a runner of a test. */
const packageSetup = JSON.stringify(
  new URL('../scripts/docker-global-setup.ts', import.meta.url).href,
);

test(
  'a runner on an ssh:// engine that force-exits while a keep-alive byte of its own reaper hold waits unread ends its SSH connection with a disconnect, not a reset, and its reaper goes',
  { skip: noEngine },
  async (t) => {
    // Arrange: the runner holds its run's reaper itself, and its global
    // teardown blocks its thread past the hold's keep-alive byte (one each
    // 15 s), so the byte waits unread on the run's SSH connection when
    // --test-force-exit ends the runner.
    await using sshd = await startSshd({
      config: [`SetEnv PATH=${dockerCli}:/usr/bin:/bin DOCKER_HOST=${engine}`],
    });
    await using directory = await new TemporaryFiles().directory('ssh-run-');
    const runFile = join(directory.path, 'run');
    const setup = join(directory.path, 'setup.ts');
    await writeFile(
      setup,
      `
      import { writeFileSync } from 'node:fs';
      import { globalSetup as setup, globalTeardown as teardown } from ${packageSetup};
      import { DockerTestbed } from ${library};
      export async function globalSetup() {
        await setup();
        await new DockerTestbed({ environment: process.env }).defaults();
        writeFileSync(${JSON.stringify(runFile)}, process.env.${TEST_RUN_ID});
      }
      let blocked = false;
      export function globalTeardown() {
        if (!blocked) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
        blocked = true;
        teardown();
      }
      `,
    );
    const file = join(directory.path, 'nothing.test.ts');
    await writeFile(
      file,
      "import { test } from 'node:test';\ntest('nothing', () => {});\n",
    );
    const runner = new Command(
      process.execPath,
      ['--test', '--test-force-exit', `--test-global-setup=${setup}`, file],
      {
        env: {
          ...runEnvironment(join(directory.path, 'state')),
          // A selected context wins over DOCKER_HOST.
          DOCKER_CONTEXT: undefined,
          DOCKER_HOST: ENGINE_HOST,
          PATH: `${(await reaching(sshd)).PATH}:${process.env.PATH}`,
        },
        clock: globalThis,
      },
    );

    // Act
    const ran = await runner.run({ signal: t.signal });

    // Assert: sshd read an SSH disconnect, and its process of the connection
    // exited; the end of the hold let the reaper remove itself.
    assert.equal(ran.exitCode, 0, ran.stdout + ran.stderr);
    await sshd.connectionsEnded({ signal: t.signal });
    const log = await readFile(sshd.log, 'utf8');
    assert.match(log, /Received disconnect from /);
    assert.doesNotMatch(log, /Connection reset/);
    const run = await readFile(runFile, 'utf8');
    await waitFor(
      async () =>
        assert.equal(await docker.containers.find(reaperName(run)), undefined),
      { signal: t.signal },
    );
  },
);

test(
  'a runner whose engine host stopped answering still exits after its tests, and its teardown removes the run’s sockets',
  { skip: noSshd },
  async (t) => {
    // Arrange: the endpoint names the engine socket, so the global setup
    // calls no docker on the engine host; the test of the run ends once
    // sshd is stopped, so the close of the run's SSH connection gets no
    // answer. The test's limit is the bound on real time.
    await using sshd = await startSshd();
    await using directory = await new TemporaryFiles().directory('ssh-run-');
    const ready = join(directory.path, 'ready');
    const go = join(directory.path, 'go');
    const file = join(directory.path, 'stopped.test.ts');
    await writeFile(
      file,
      `
      import { test } from 'node:test';
      import { existsSync, writeFileSync } from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      test('the engine host stops answering', async () => {
        writeFileSync(${JSON.stringify(ready)}, process.env.${TEST_RUN_ID});
        while (!existsSync(${JSON.stringify(go)})) await setTimeout(50);
      });
      `,
    );
    const running = new Command(
      process.execPath,
      runnerArgs('--test-force-exit', file),
      {
        env: {
          ...runEnvironment(join(directory.path, 'state')),
          // A selected context wins over DOCKER_HOST.
          DOCKER_CONTEXT: undefined,
          DOCKER_HOST: `${ENGINE_HOST}/var/run/docker.sock`,
          PATH: `${(await reaching(sshd)).PATH}:${process.env.PATH}`,
        },
        clock: globalThis,
      },
    ).run({ signal: t.signal });
    const run = await Promise.race([
      waitFor(() => readFile(ready, 'utf8'), { signal: t.signal }),
      running.then((early) => {
        throw new ExitError('node', early);
      }),
    ]);
    sshd.kill('SIGSTOP');

    // Act
    await writeFile(go, '');
    const ran = await running;

    // Assert
    assert.equal(ran.exitCode, 0, ran.stdout + ran.stderr);
    assert.equal(existsSync(`/tmp/zukhruf-testing-${run}`), false);
  },
);

test(
  'in a run whose global setup serves no control master, shell fails with the error of the master socket',
  { skip: noSshd },
  async () => {
    // Arrange: a host in a run has no connection of its own.
    await using directory = await new TemporaryFiles().directory('run-');
    const host = new DockerHost(ENGINE_HOST, {
      master: join(directory.path, 'ssh.sock'),
    });

    // Act
    const shell = host.shell('echo on its own');

    // Assert
    await assert.rejects(shell, { code: 'ENOENT' });
  },
);

test(
  'in a run whose control master is gone, a connection to a forward ends, and close rejects with the error of the master socket',
  { skip: noSshd },
  async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('run-');
    const host = new DockerHost(ENGINE_HOST, {
      master: join(directory.path, 'ssh.sock'),
    });
    const forward = await host.forward(80);
    const socket = connect(forward.port, '127.0.0.1');
    socket.on('error', () => {});

    // Act
    await once(socket, 'close');

    // Assert
    await assert.rejects(forward.close(), (error: Error) => {
      assert.match(error.message, /^Docker SSH forwarding was lost: /);
      assert.equal(Reflect.get(Object(error.cause), 'code'), 'ENOENT');
      return true;
    });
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
