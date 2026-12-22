import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { type IncomingMessage, get as getHttp } from 'node:http';
import { get } from 'node:https';
import { type Socket, connect, createServer } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { type TestContext, describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect as connectTls } from 'node:tls';

import { createClock } from '@sinonjs/fake-timers';

import { untilAborted } from '@zukhruf/async';
import {
  BindSourceNotFoundError,
  type Container,
  ContainerNotFoundError,
  Docker,
} from '@zukhruf/docker';
import { DockerLeases } from '@zukhruf/docker-lease';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import {
  Command,
  ExitError,
  type PipedProcess,
  type Process,
  ProcessEndedError,
} from '@zukhruf/process';

import { retryUntilReady } from '../async/retry-until-ready.ts';
import { waitFor } from '../async/wait-for.ts';
import type { Database } from '../databases/database.ts';
import { Postgres } from '../databases/postgres.ts';
import { childEnvironment } from '../testing/child-process.ts';
import { engine, proxyless } from '../testing/current-engine.ts';
import { docker } from '../testing/engine-client.ts';
import { EngineProxy, type ProxiedRequest } from '../testing/engine-proxy.ts';
import { DockerTestbed } from './index.ts';
import {
  LEASE_IMAGE,
  REAPER_DEFAULTS,
  REAPER_IMAGE,
  REAPER_LABEL,
  ReaperHold,
  type ReaperSettings,
  SERVER_LABEL,
  reaperName,
  reaperRequest,
} from './reaper.ts';
import { directoryParent, runId } from './run-records.ts';

const RUN_LABEL = 'dev.zukhruf.testing.run';
/**
 * The creator lease of a reaper that the test creates itself: no container
 * has this name, so the reaper's first look finds its creator gone, as for a
 * process killed before its hold (ADR 0033).
 */
const GONE_CREATOR = 'zukhruf-testing-creator-gone';
const KIND_LABEL = 'dev.zukhruf.testing.kind';
/** The label that gives a test shared servers of its own, as database-cleanup.integration.test.ts does. */
const SCOPE_LABEL = 'dev.zukhruf.testing.verification';
const DATABASE_LABEL = 'dev.zukhruf.testing.database';
const DATABASE_SERVER_LABEL = 'dev.zukhruf.testing.database.server';
/** The kind of a lease; a creator lease has the value `creator`. */
const LEASE_KIND_LABEL = 'dev.zukhruf.testing.lease';

/** Pulls `image` when the engine of this process does not have it. */
async function present(image: string): Promise<void> {
  if ((await docker.images.inspect(image)) === undefined)
    await docker.images.pull(image);
}

/**
 * Short inputs, as the tests of Ryuk give it (ADR 0020, item 4), with the
 * shipped request time limit: a tighter one races the engine calls on a loaded
 * runner, and a call that hits it keeps the reaper (#5266, #5482, #5635). A
 * test of the limit sets its own.
 */
const quick: ReaperSettings = {
  ...REAPER_DEFAULTS,
  grace: 300,
  interval: 200,
  passes: 2,
  retries: 2,
};

/**
 * The groups of this file, which run at the same time: each test scopes its
 * objects by its own run id, and each second engine and each SSH server is its
 * own (3aa1fb2c). Node runs the suites at the top level of a file one after
 * another, so `group` keeps each one for the suite at the end of this file,
 * which runs them all at once. The tests at the top level run alone, before
 * it.
 */
const groups: (() => void)[] = [];
const group = (name: string, suite: () => void): void => {
  groups.push(() => {
    describe(name, suite);
  });
};

/** A Node process that runs `source`, with `Docker`, `ReaperHold` and `DockerTestbed` in scope, and the lines it prints. */
interface Program {
  child: PipedProcess;
  /** The next line that the program printed. Rejects when it ends first. */
  line(): Promise<string>;
  /** Writes a line to its standard input. */
  send(text: string): void;
}

async function program(
  source: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Program> {
  const child = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
        import { ReaperHold } from ${JSON.stringify(new URL('./reaper.ts', import.meta.url).href)};
        import { DockerTestbed } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
        ${source}
      `,
    ],
    { name: 'the program', env, clock: globalThis },
  ).start({ stderr: 'inherit' });
  const lines = child.lines()[Symbol.asyncIterator]();
  return {
    child,
    line: async () => {
      const next = await lines.next();
      if (next.done === true)
        throw new ProcessEndedError(
          child.name,
          await child.ended,
          // Its stderr is the stderr of this program, so the error holds none.
          '',
          'it printed a line',
        );
      return next.value;
    },
    send: (text) => child.stdin.write(`${text}\n`),
  };
}

/** A program that is a test process: a run of its own (ADR 0048). */
interface TestProcess extends Program {
  /** The run of the process. */
  run: string;
  /** Lets the process run its source, once the test arranged what its run needs. */
  go(): void;
}

/**
 * A test process with `environment` over this process's: it prints its run,
 * waits for go(), then runs `source`, with the lines of its standard input
 * after the go in `input`.
 */
async function testProcess(
  source: string,
  environment: NodeJS.ProcessEnv,
): Promise<TestProcess> {
  const started = await program(
    `
      import { createInterface } from 'node:readline';
      const { runId } = await import(${JSON.stringify(new URL('./run-records.ts', import.meta.url).href)});
      const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
      console.log(runId);
      await input.next();
      ${source}
    `,
    { ...process.env, ...environment },
  );
  return {
    ...started,
    run: await started.line(),
    go: () => started.send('go'),
  };
}

/** A process with `env` that holds the reaper of `run` with `settings`, prints a line, and lives until it is killed. */
async function holder(
  run: string,
  settings: ReaperSettings,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Process> {
  const { child, line } = await program(
    `
    const docker = await Docker.connect({ clock: globalThis, environment: process.env });
    await ReaperHold.take(docker, docker.host, ${JSON.stringify(run)}, ${JSON.stringify(settings)}, globalThis);
    console.log('held');
    setInterval(() => {}, 60_000);
  `,
    env,
  );
  assert.equal(await line(), 'held');
  return child;
}

/**
 * A process that holds the reaper of `run` with `settings`, then creates and
 * starts a container of the run, prints its id, and lives until it is killed.
 */
function creator(run: string, settings: ReaperSettings): Promise<Program> {
  return program(`
    const docker = await Docker.connect({ clock: globalThis, environment: process.env });
    await ReaperHold.take(docker, docker.host, ${JSON.stringify(run)}, ${JSON.stringify(settings)}, globalThis);
    const container = await docker.containers.create({
      Image: 'alpine:latest',
      Cmd: ['sleep', '3600'],
      Labels: { ${JSON.stringify(RUN_LABEL)}: ${JSON.stringify(run)} },
    });
    await container.start();
    console.log(container.id);
    setInterval(() => {}, 60_000);
  `);
}

/**
 * A test process with `environment` over this process's: after go(), it
 * holds its run's reaper through `DockerTestbed.defaults()` once, prints the
 * labels as JSON, and then, for each line `create`, creates a container with
 * those labels through a client of its own, as a sandbox launcher does, and
 * prints its id.
 */
function launcher(environment: NodeJS.ProcessEnv): Promise<TestProcess> {
  return testProcess(
    `
      const testbed = new DockerTestbed({ environment: process.env });
      const { Labels } = await testbed.defaults();
      const docker = await Docker.connect({ clock: globalThis, environment: process.env });
      console.log(JSON.stringify(Labels));
      for (let command = await input.next(); !command.done; command = await input.next()) {
        if (command.value !== 'create') continue;
        const container = await docker.containers.create({ Image: 'alpine:latest', Cmd: ['sleep', '3600'], Labels });
        await container.start();
        console.log(container.id);
      }
    `,
    environment,
  );
}

async function killed(child: Process): Promise<void> {
  child.signal('SIGKILL');
  await child.ended;
}

/** A started container of the run `run`, with `labels` and an anonymous volume. */
async function object(
  run: string,
  labels: Record<string, string> = {},
): Promise<string> {
  const container = await docker.containers.create({
    Image: 'alpine:latest',
    Cmd: ['sleep', '3600'],
    Labels: { [RUN_LABEL]: run, ...labels },
    Volumes: { '/data': {} },
  });
  await container.start();
  return container.id;
}

const exists = async (id: string): Promise<boolean> =>
  (await docker.containers.find(id)) !== undefined;

const volumeExists = async (name: string): Promise<boolean> =>
  (await docker.volumes.find(name)) !== undefined;

/**
 * True when the reaper `id` of `run` on the engine of `client` is a kept
 * reaper (ADR 0031): it exited with 0 under the name
 * `<reaperName(run)>-<self>` after a call hit its request time limit, as
 * endedOnce reads it.
 */
const keptReaper = async (
  id: string,
  run: string,
  client = docker,
): Promise<boolean> => {
  const reaper = await (await client.containers.find(id))?.inspect();
  return (
    reaper?.State?.Status === 'exited' &&
    reaper.State.ExitCode === 0 &&
    reaper.Name?.startsWith(`/${reaperName(run)}-`) === true
  );
};

/** True when the reaper `id` of `run` ended: it is gone, or it is a kept reaper. */
const reaperEnded = async (id: string, run: string): Promise<boolean> =>
  (await docker.containers.find(id)) === undefined ||
  (await keptReaper(id, run));

const reapers = async (run: string, client = docker): Promise<string[]> =>
  (
    await client.containers.list({
      all: true,
      filters: { label: [`${REAPER_LABEL}=${run}`] },
    })
  ).map(({ Id }) => Id);

/** The path of an exec create. */
const EXEC = /^\/containers\/[^/]+\/exec$/;

/**
 * Accepts the exec create of a hold of the reaper of `run`. A process holds
 * its lease with an exec too, so the first exec create of a process that
 * creates the reaper is the one of its creator lease.
 */
const inReaper =
  (run: string) =>
  async ({ path }: ProxiedRequest): Promise<boolean> =>
    (await reapers(run)).some((id) => path === `/containers/${id}/exec`);

/** The PIDs of the `cat` processes in the reaper `id` on the engine of `client`: one for each holder. */
async function holdersOf(id: string, client = docker): Promise<string[]> {
  const reaper = await client.containers.find(id);
  if (reaper === undefined) return [];
  const { stdout } = await reaper.exec({ Cmd: ['pgrep', '-x', 'cat'] });
  return stdout.split('\n').filter((pid) => pid !== '');
}

/** The anonymous volumes of the container `id`. */
async function volumesOf(id: string): Promise<string[]> {
  const inspected = await (await docker.containers.find(id))?.inspect();
  return (inspected?.Mounts ?? []).flatMap(({ Name }) =>
    Name === undefined ? [] : [Name],
  );
}

/** Removes what the test made: the containers and volumes of `run`, its reaper, and `others`. */
async function removeRun(run: string, others: string[] = []): Promise<void> {
  const filters = {
    label: [`${RUN_LABEL}=${run}`],
  };
  for (const id of [
    ...(await reapers(run)),
    ...others,
    ...(await docker.containers.list({ all: true, filters })).map(
      ({ Id }) => Id,
    ),
  ])
    await (await docker.containers.find(id))?.remove({ force: true, v: true });
  for (const { Name } of await docker.volumes.list({ filters }))
    await (await docker.volumes.find(Name))?.remove({ force: true });
}

const gone = (t: TestContext, check: () => Promise<void>) =>
  waitFor(check, { signal: t.signal, interval: 100 });

/**
 * The state of the exec `id` on the engine of this process, from its
 * GET /exec/{id}/json: `Pid` is 0 until the engine starts its process.
 */
async function execState(
  id: string,
): Promise<{ Pid: number; ContainerID: string }> {
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  getHttp(
    { socketPath: new URL(engine).pathname, path: `/exec/${id}/json` },
    resolve,
  ).once('error', reject);
  const state: { Pid: number; ContainerID: string } = JSON.parse(
    await text(await promise),
  );
  return state;
}

/**
 * Waits until `check` passes and the engine of `client` has no reaper of
 * `run`: the reaper removed itself. A kept reaper of the run never goes, so
 * it fails the wait at once, with what that reaper wrote.
 */
async function reaperRemoved(
  t: TestContext,
  run: string,
  check: () => Promise<void>,
  client = docker,
): Promise<void> {
  const kept = await waitFor(
    async () => {
      for (const id of await reapers(run, client))
        if (await keptReaper(id, run, client)) return id;
      await check();
      assert.deepEqual(await reapers(run, client), []);
      return undefined;
    },
    { signal: t.signal, interval: 100 },
  );
  if (kept === undefined) return;
  const logs = await (await client.containers.find(kept))?.logs();
  assert.fail(`the reaper ${kept} kept its container:\n${logs?.stderr ?? ''}`);
}

/**
 * Gives the id of the exec of the next `event` in the container `id`, from
 * `since` on: of the exec `exec` only, when given.
 */
async function execEvent(
  id: string,
  since: number,
  event: 'exec_start' | 'exec_die',
  signal: AbortSignal,
  exec?: string,
): Promise<string> {
  for await (const { Actor } of docker.events({
    since,
    filters: { container: [id], event: [event] },
    signal,
  })) {
    const found = Actor?.Attributes?.execID;
    if (exec === undefined || found === exec) {
      assert.ok(found !== undefined, `the ${event} event has an exec id`);
      return found;
    }
  }
  throw new Error('the events of the engine ended');
}

/**
 * Starts the reaper of `run` with `settings`, and with no wait for a first
 * holder, with each of its engine requests through `proxy`, as moby-ryuk's
 * tests give its reaper a client that fails chosen calls. A native Linux
 * engine runs on this machine, so the reaper mounts the proxy's socket as its
 * socket: a relay on the gateway of the engine's bridge meets the firewall of
 * this machine, which may refuse connections from the bridge, as NixOS's does
 * (#7875). Docker Desktop's engine cannot mount a socket of this machine, so
 * its reaper's `docker` CLI reads `DOCKER_HOST`, a TCP port of this process
 * that forwards to the proxy, at host.docker.internal.
 * Gives its id, and its end once (endedOnce).
 */
async function proxiedReaper(
  stack: AsyncDisposableStack,
  proxy: EngineProxy,
  run: string,
  settings: ReaperSettings,
  creator = GONE_CREATOR,
): Promise<{ id: string; finished: Promise<'removed' | 'kept'> }> {
  await present('alpine:latest');
  const resolves = await docker.containers.run({
    Image: 'alpine:latest',
    Cmd: ['getent', 'hosts', 'host.docker.internal'],
    HostConfig: { AutoRemove: true },
  });
  const desktop = resolves.exitCode === 0;
  const socket = proxy.host.slice('unix://'.length);
  await present(REAPER_IMAGE);
  const body = reaperRequest(
    run,
    { ...settings, firstHolder: 0 },
    desktop ? '/var/run/docker.sock' : socket,
    directoryParent(docker.host),
    creator,
  );
  if (desktop) {
    const relay = createServer((client) => {
      const upstream = connect(socket);
      client.pipe(upstream).pipe(client);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    relay.listen(0, '127.0.0.1');
    await once(relay, 'listening');
    stack.defer(
      () => new Promise<void>((resolve) => relay.close(() => resolve())),
    );
    const address = relay.address();
    assert.ok(address !== null && typeof address === 'object');
    body.Env = [
      ...body.Env,
      `DOCKER_HOST=tcp://host.docker.internal:${address.port}`,
    ];
  }
  const since = Math.floor(Date.now() / 1000) - 1;
  const reaper = await docker.containers.create(body, {
    name: reaperName(run),
  });
  const finished = endedOnce(run, since);
  finished.catch(() => {});
  await reaper.start();
  return { id: reaper.id, finished };
}

/**
 * Resolves when the reaper of `run` ended, from `since` on, after one start
 * and one end, with how it ended. It follows the reaper by the label of its
 * run, which a rename keeps, so a test starts it before the reaper exists:
 * the engine replays only its last 256 events from `since`, and the tests
 * that run beside it fill those with events of their own. A reaper removes itself, so its exit
 * code is 137 at its end and the engine destroys it: `removed`. A reaper with
 * a call that hit its request time limit exits 0 under the name of a kept
 * reaper, and stays (ADR 0031): `kept`. A crash that its restart policy
 * followed with a start rejects.
 */
async function endedOnce(
  run: string,
  since: number,
): Promise<'removed' | 'kept'> {
  const actions: (string | undefined)[] = [];
  for await (const { Action, Actor } of docker.events({
    since,
    filters: {
      type: ['container'],
      label: [`${REAPER_LABEL}=${run}`],
      event: ['start', 'die', 'destroy'],
    },
  })) {
    const kept =
      Action === 'die' &&
      Actor?.Attributes?.exitCode === '0' &&
      Actor.Attributes.name?.startsWith(`${reaperName(run)}-`) === true;
    actions.push(kept ? 'kept' : Action);
    if (kept || Action === 'destroy') break;
  }
  const end = actions.at(-1) === 'kept' ? 'kept' : 'removed';
  assert.deepEqual(
    actions,
    end === 'kept' ? ['start', 'kept'] : ['start', 'die', 'destroy'],
    'the reaper ends once, and its policy never starts it again',
  );
  return end;
}

/** `promise`, or, when `signal` aborts first, a rejection that names `what`. */
async function within<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  what: string,
): Promise<T> {
  try {
    return await untilAborted(promise, signal);
  } catch (error) {
    if (signal.aborted && error === signal.reason) {
      throw new Error(`${what} did not happen`, { cause: error });
    }
    throw error;
  }
}

/** The name of the sweep lease of `fingerprint`: the name each reaper and each test process of that server agree on (ADR 0014). */
const sweepLease = (fingerprint: string): string =>
  `zukhruf-testing-server-sweep-${fingerprint}`;

/** A container with the name and the label of the reaper of `run` that exited and stays, unlike a real one, which removes itself at its end. */
async function staleReaper(run: string): Promise<string> {
  const stale = await docker.containers.create(
    {
      Image: 'alpine:latest',
      Cmd: ['true'],
      Labels: { [REAPER_LABEL]: run },
    },
    { name: reaperName(run) },
  );
  await stale.start();
  await stale.wait({ condition: 'not-running' });
  return stale.id;
}

/**
 * A test process that, after go(), makes a directory with
 * `DockerTestbed.directory()` and writes a file in it, runs `fill` with
 * `testbed` and `directory` in scope, prints the directory's path, and lives
 * until it is killed.
 */
function directoryMaker(fill: string): Promise<TestProcess> {
  return testProcess(
    `
      const testbed = new DockerTestbed({ environment: process.env });
      const directory = await testbed.directory();
      await directory.writeFile('file.txt', 'owned');
      ${fill}
      console.log(directory.path);
      setInterval(() => {}, 60_000);
    `,
    {},
  );
}

/** Whether the engine's host has `path`: the engine refuses a bind mount whose source its host does not have. */
async function onEngineHost(path: string): Promise<boolean> {
  try {
    await docker.containers.run({
      Image: 'alpine:latest',
      Cmd: ['true'],
      HostConfig: {
        Mounts: [{ Type: 'bind', Source: path, Target: '/probe' }],
      },
    });
    return true;
  } catch (error) {
    if (error instanceof BindSourceNotFoundError) return false;
    throw error;
  }
}

/** Marks a reaper with the source of its socket on the engine's host (ADR 0020, item 14). */
const SOCKET_LABEL = 'dev.zukhruf.testing.reaper.socket';

/** A second engine of this run, and a client of it through a unix socket of this machine. */
interface SecondEngine extends AsyncDisposable {
  /** The container of the second engine, on the engine of this process. */
  container: Container;
  client: Docker;
  /** The `unix://` host of the relay. */
  host: string;
  /** Stops the dockerd of the second engine and resolves when its next dockerd answers: a restart of the engine. Its wait ends at `signal`. */
  restart(signal: AbortSignal): Promise<void>;
}

/** A path of a unix socket that fits the 104 bytes of macOS. */
const shortSocket = () => `/tmp/zt-${randomUUID().slice(0, 8)}.sock`;

/**
 * A relay at a socket path of its own to the engine at the unix socket
 * `engine`, behind an EngineProxy, which sends each request on a connection
 * of its own. It answers one exec start as Moby answers the start of an exec
 * whose container's process ended after the exec's create: `refuse` gets the
 * id of each exec until it gives the id of that container, and undefined lets
 * an exec start. The relay then sends the upgrade, the engine's refusal as a
 * frame of standard output, and the end of the connection. Moby writes the refusal into the hijacked output
 * (`postContainerExecStart`); measured on Moby 29.9.3, which leaves that exec
 * with exit code 128 and no process (#7344).
 */
async function refusingRelay(
  engine: string,
  refuse: (exec: string) => Promise<string | undefined>,
): Promise<{ path: string; refused: () => number } & AsyncDisposable> {
  const path = shortSocket();
  let refused = 0;
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  const answer = (client: Socket, id: string) => {
    const text = Buffer.from(
      `FailedPrecondition: container ${id} init process is not running: failed precondition\r\n`,
    );
    const frame = Buffer.alloc(8);
    frame[0] = 1;
    frame.writeUInt32BE(text.byteLength, 4);
    client.end(
      Buffer.concat([
        Buffer.from(
          'HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
        ),
        frame,
        text,
      ]),
    );
  };
  const forward = (client: Socket, head: Buffer) => {
    const upstream = connect(engine);
    track(upstream);
    upstream.write(head);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.pipe(upstream).pipe(client);
  };
  const relay = createServer((client) => {
    track(client);
    client.on('error', () => client.destroy());
    let head = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      if (!head.includes('\r\n\r\n')) return;
      client.off('data', read);
      client.pause();
      const line = head.subarray(0, head.indexOf('\r\n')).toString();
      const exec = /^POST \/v[\d.]+\/exec\/([^/]+)\/start /.exec(line)?.[1];
      if (refused > 0 || exec === undefined) {
        forward(client, head);
        return;
      }
      refuse(exec).then(
        (id) => {
          if (id === undefined) {
            forward(client, head);
            return;
          }
          refused += 1;
          answer(client, id);
        },
        (error: unknown) =>
          client.destroy(Error.isError(error) ? error : undefined),
      );
    };
    client.on('data', read);
  });
  relay.listen(path);
  await once(relay, 'listening');
  return {
    path,
    refused: () => refused,
    [Symbol.asyncDispose]: async () => {
      const closed = new Promise<void>((resolve) =>
        relay.close(() => resolve()),
      );
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

/**
 * The TLS options of a client of a docker:dind engine: the client
 * certificate that its entrypoint writes to /certs/client before it starts
 * dockerd, read through the Engine API, and `docker`, a name of the server
 * certificate, which does not name the address of the engine's host.
 */
async function dindClient(
  container: Container,
): Promise<{ ca: string; cert: string; key: string; servername: string }> {
  const [ca = '', cert = '', key = ''] = await Promise.all(
    ['ca', 'cert', 'key'].map(async (name) => {
      const read = await container.exec({
        Cmd: ['cat', `/certs/client/${name}.pem`],
      });
      if (read.exitCode !== 0)
        throw new Error(`cat ${name}.pem exited with ${read.exitCode}`);
      return read.stdout;
    }),
  );
  return { ca, cert, key, servername: 'docker' };
}

/**
 * A docker-in-docker engine, created by this run's testbed, whose dockerd
 * listens on each path of `sockets`, with `binds`, and a unix socket at
 * `relay` on this machine that relays to its TCP port over TLS. The testbed
 * publishes that port on the address of the engine's host only (ADR 0049),
 * and the port takes only a client with the certificate of the engine.
 */
async function secondEngine({
  sockets,
  binds = [],
  relay,
}: {
  sockets: [string, ...string[]];
  binds?: string[];
  relay: string;
}): Promise<SecondEngine> {
  const [first, ...rest] = sockets;
  await using stack = new AsyncDisposableStack();
  const service = stack.use(
    await new DockerTestbed({ environment: process.env }).serve(
      {
        Image: 'docker:28.5.2-dind',
        // Its first process starts dockerd again each time it ends, so a test
        // restarts the engine with no start of its container: each start
        // publishes the port on another port of the engine's host.
        Entrypoint: [
          'sh',
          '-c',
          'while :; do dockerd-entrypoint.sh "$@"; done',
          'sh',
        ],
        // Only flags: the entrypoint then makes the certificates of the
        // image's TLS and listens on 2376 with them, and on DOCKER_HOST, the
        // first socket, which is not /var/run/docker.sock when a bind has it.
        Cmd: rest.map((socket) => `--host=unix://${socket}`),
        Env: [`DOCKER_HOST=unix://${first}`],
        HostConfig: { Privileged: true, Binds: binds },
      },
      {
        internalPort: 2376,
        wait: {
          until: ({ container, host, port }) =>
            retryUntilReady(
              async () => {
                const tls = await dindClient(container);
                const { statusCode } = await new Promise<IncomingMessage>(
                  (resolve, reject) => {
                    get(
                      { host, port, path: '/_ping', agent: false, ...tls },
                      (response) => resolve(response.resume()),
                    ).once('error', reject);
                  },
                );
                if (statusCode !== 200)
                  throw new Error(`The ping answered ${statusCode}`);
              },
              { maxRetryTime: 60_000 },
            ),
          timeout: 60_000,
        },
      },
    ),
  );
  const tls = await dindClient(service.container);
  const connections = new Set<Socket>();
  // Half-open: a client ends its input of an exec before the engine sent the
  // output, which a relay that closes both ways at that end loses.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    // A TLS socket takes the half-open of the socket that it wraps.
    const upstream = connectTls({
      socket: connect({
        port: service.port,
        host: service.host,
        allowHalfOpen: true,
      }),
      ...tls,
    });
    for (const socket of [client, upstream]) {
      connections.add(socket);
      socket.on('close', () => connections.delete(socket));
    }
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  server.listen(relay);
  await once(server, 'listening');
  stack.defer(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of connections) socket.destroy();
      }),
  );
  await chmod(relay, 0o600);
  const host = `unix://${relay}`;
  const client = stack.use(
    await Docker.connect({
      clock: globalThis,
      environment: { DOCKER_HOST: host },
    }),
  );
  // Platform setup that no product operation exposes: the second engine starts
  // with no image, and a pull from Docker Hub inside it in each test is slow
  // and meets the rate limit of Docker Hub. The engine of this process has
  // each image that the tests, the reaper and its creator lease (ADR 0033)
  // use there, or pulls it once, and loads it into the second engine. The
  // docker CLI copies them on the engine's host, in a container in the
  // network of the second engine, so the images do not go to this machine and
  // back: from a remote engine, the 80 MB took 24 s of each test over the
  // link.
  const images = [REAPER_IMAGE, LEASE_IMAGE, 'alpine:latest'];
  for (const image of images) await present(image);
  const copied = await docker.containers.run({
    Image: REAPER_IMAGE,
    Entrypoint: [
      'sh',
      '-c',
      'tls=$(mktemp -d) && printf %s "$CA" > "$tls/ca.pem" && printf %s "$CERT" > "$tls/cert.pem" && printf %s "$KEY" > "$tls/key.pem" && docker save "$@" | docker --host tcp://127.0.0.1:2376 --tlsverify --tlscacert "$tls/ca.pem" --tlscert "$tls/cert.pem" --tlskey "$tls/key.pem" load',
      'sh',
    ],
    Cmd: images,
    Env: [`CA=${tls.ca}`, `CERT=${tls.cert}`, `KEY=${tls.key}`],
    HostConfig: {
      Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
      NetworkMode: `container:${service.container.id}`,
    },
  });
  assert.equal(copied.exitCode, 0, copied.stderr);
  const owned = stack.move();
  return {
    container: service.container,
    client,
    host,
    restart: async (signal) => {
      const stopped = await service.container.exec({
        Cmd: [
          'sh',
          '-c',
          'pid=$(pidof dockerd) && kill "$pid" && while kill -0 "$pid" 2>/dev/null; do sleep 0.05; done',
        ],
      });
      if (stopped.exitCode !== 0)
        throw new Error(`The stop of dockerd exited with ${stopped.exitCode}`);
      await waitFor(() => client.info(), { signal, interval: 100 });
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** The source of the socket of each reaper of `run` on the engine of `client`. */
const reaperSockets = async (client: Docker, run: string) =>
  (
    await client.containers.list({
      all: true,
      filters: { label: [`${REAPER_LABEL}=${run}`] },
    })
  )
    // The socket label is the contract of ADR 0020, item 14, and the only view of which socket a reaper used.
    .map(({ Labels }) => Labels?.[SOCKET_LABEL]);

/**
 * The source of the socket of each reaper of `run` that the second engine
 * removes from now on, in order. The stream starts at the second engine's own
 * clock, so an event before the stream attaches is still in it.
 */
async function removedReapers(second: SecondEngine, run: string) {
  const { stdout } = await second.container.exec({ Cmd: ['date', '+%s'] });
  const since = Number(stdout.trim());
  const watch = new AbortController();
  const sockets: (string | undefined)[] = [];
  const watching = (async () => {
    for await (const { Actor } of second.client.events({
      since,
      filters: { label: [`${REAPER_LABEL}=${run}`], event: ['destroy'] },
      signal: watch.signal,
    }))
      // The socket label is the contract of ADR 0020, item 14, and the only view of which socket a reaper used.
      sockets.push(Actor?.Attributes?.[SOCKET_LABEL]);
  })();
  watching.catch(() => {});
  return { sockets, [Symbol.dispose]: () => watch.abort() };
}

/** A started container of the run `run` on the engine of `client`. */
async function objectOn(client: Docker, run: string): Promise<string> {
  const container = await client.containers.create({
    Image: 'alpine:latest',
    Cmd: ['sleep', '3600'],
    // Its sleep is PID 1 and ignores SIGTERM: a restart of the engine would
    // wait 10 s for it.
    StopSignal: 'SIGKILL',
    Labels: { [RUN_LABEL]: run },
  });
  await container.start();
  return container.id;
}

/** The holders of the running reaper of `run` on the engine of `client`: none while no reaper of it runs. */
async function heldOn(client: Docker, run: string): Promise<number> {
  const [reaper] = await client.containers.list({
    filters: { label: [`${REAPER_LABEL}=${run}`] },
  });
  return reaper === undefined ? 0 : (await holdersOf(reaper.Id, client)).length;
}

/** The environment of a process whose engine is `proxy`: a selected context would win over DOCKER_HOST. */
const proxied = (proxy: EngineProxy): NodeJS.ProcessEnv => ({
  DOCKER_CONTEXT: undefined,
  DOCKER_HOST: proxy.host,
});

/**
 * A test process with `environment` over this process's that, after go(),
 * takes a database of `fixture`, exported from `module`, on the server of
 * `labels`, prints its name and its server as JSON, then awaits `then` with
 * the database as `handle` and prints `then`, and lives until it is killed.
 */
function taker(
  environment: NodeJS.ProcessEnv,
  labels: Record<string, string>,
  then = '',
  { fixture, module } = {
    fixture: 'Postgres',
    module: '../databases/postgres.ts',
  },
): Promise<TestProcess> {
  return testProcess(
    `
      const { ${fixture} } = await import(${JSON.stringify(new URL(module, import.meta.url).href)});
      const handle = await new ${fixture}({ environment: process.env, labels: ${JSON.stringify(labels)} }).database();
      console.log(JSON.stringify({ database: handle.database, server: handle.containerId }));
      ${then === '' ? '' : `await ${then}; console.log('then');`}
      setInterval(() => {}, 60_000);
    `,
    environment,
  );
}

/** The records of the database `database` on the engine. */
const recordsOfDatabase = async (database: string): Promise<string[]> =>
  (
    await docker.volumes.list({
      filters: { label: [`${DATABASE_LABEL}=${database}`] },
    })
  ).map(({ Name }) => Name);

/** The databases of the run `run` on the Postgres server of `handle`. */
async function databasesOf(
  handle: Pick<Database, 'containerId' | 'user'>,
  run: string,
): Promise<string[]> {
  const server = await docker.containers.find(handle.containerId);
  assert.ok(server);
  const { exitCode, stdout, output } = await server.exec({
    Cmd: [
      'psql',
      '-U',
      handle.user,
      '-d',
      'postgres',
      '-Atc',
      `SELECT datname FROM pg_database WHERE starts_with(datname, 'test_${run.replaceAll('-', '')}_')`,
    ],
  });
  assert.equal(exitCode, 0, output);
  return stdout.split('\n').filter((name) => name !== '');
}

// Each test scopes its objects by its own run id, so these run four at a time.
group('the reaper of a run', () => {
  test('one reaper of a run keeps the run’s objects while one of its holders lives, and removes them, with their anonymous volumes, after the last one ended', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    const holders: Process[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      for (const child of holders) await killed(child);
      await removeRun(run);
    });

    holders.push(await holder(run, quick), await holder(run, quick));
    const id = await object(run);
    const anonymous = await volumesOf(id);
    const { name: volume } = await docker.volumes.create({
      Labels: { [RUN_LABEL]: run },
    });
    const reapersWhileHeld = await reapers(run);

    await killed(holders[0]!);
    // A fixed window, longer than the grace and each pass of the reaper: the
    // test proves that the reaper removed nothing while one holder lives.
    await delay(quick.grace + quick.interval * quick.passes + 2_000);
    const keptWhileOneHolds = [await exists(id), await volumeExists(volume)];
    await killed(holders[1]!);

    assert.equal(reapersWhileHeld.length, 1);
    assert.deepEqual(keptWhileOneHolds, [true, true]);
    await reaperRemoved(t, run, async () => {
      assert.equal(await exists(id), false);
      assert.equal(await volumeExists(volume), false);
      for (const name of anonymous)
        assert.equal(await volumeExists(name), false);
    });
  });

  test('the reaper of a run keeps a shared server that carries the run’s label', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run));

    const child = await holder(run, quick);
    cleanup.defer(() => killed(child));
    const server = await object(run, { [SERVER_LABEL]: randomUUID() });
    const owned = await object(run);

    await killed(child);

    await reaperRemoved(t, run, async () =>
      assert.equal(await exists(owned), false),
    );
    assert.equal(await exists(server), true);
  });

  test('a holder that comes during the grace stops the countdown, and the reaper acts after that holder ended', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    // Much longer than the start of a holder, so the second holder comes within it.
    const settings = { ...quick, grace: 15_000 };
    const holders: Process[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      for (const child of holders) await killed(child);
      await removeRun(run);
    });

    holders.push(await holder(run, settings));
    const id = await object(run);
    const [reaper] = await reapers(run);
    assert.ok(reaper);

    await killed(holders[0]!);
    holders.push(await holder(run, settings));
    const heldAgain = {
      reapers: await reapers(run),
      holders: (await holdersOf(reaper)).length,
      kept: await exists(id),
    };
    await killed(holders[1]!);

    assert.deepEqual(heldAgain, {
      reapers: [reaper],
      holders: 1,
      kept: true,
    });
    await gone(t, async () => assert.equal(await exists(id), false));
  });

  test(
    'a reaper whose removal fails tries it again one interval later, and removes the volume once the engine allows it',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await present('alpine:latest');
      await using stack = new AsyncDisposableStack();
      const others: string[] = [];
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run, others));

      const { name: volume } = await docker.volumes.create({
        Labels: { [RUN_LABEL]: run },
      });
      // Not of the run: the engine refuses the removal of the volume while it runs.
      const using = await docker.containers.create({
        Image: 'alpine:latest',
        Cmd: ['sleep', '3600'],
        HostConfig: { Binds: [`${volume}:/data`] },
      });
      others.push(using.id);
      await using.start();
      const proxy = stack.use(await EngineProxy.start(engine));
      const removal = `/volumes/${volume}`;
      // The reaper tries a removal again only after the engine refused it, so a
      // second try means the first was refused. The volume is freed before the
      // engine gets that second try.
      let tries = 0;
      proxy.intercept('DELETE', removal, async () => {
        tries += 1;
        if (tries === 2) await using.remove({ force: true });
      });

      await proxiedReaper(stack, proxy, run, {
        ...quick,
        interval: 500,
        passes: 0,
        retries: 8,
      });

      await reaperRemoved(t, run, async () =>
        assert.equal(await volumeExists(volume), false),
      );
      const deletes = proxy.requests.filter(
        ({ method, path }) => method === 'DELETE' && path === removal,
      );
      assert.ok(
        deletes.length >= 2,
        `${deletes.length} removals of the volume`,
      );
    },
  );

  test('a reaper whose drop of a database never gets an answer ends within its request time limit, keeps that database, removes the run’s containers, and keeps its stopped container with a line that names the drop', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    const database = `test_${run.replaceAll('-', '')}_0123456789abcdef`;
    // The shipped request time limit: a tighter one races the other calls of
    // the pass under load, not the drop.
    const settings = {
      ...quick,
      grace: 100,
      passes: 0,
      requestTimeout: REAPER_DEFAULTS.requestTimeout,
    };
    const others: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run, others));

    // A shared Postgres server whose psql never ends a drop. The database is
    // a file that the drop would remove. A drop writes its command to
    // /dropped first.
    const fake = await docker.containers.create({
      Image: 'alpine:latest',
      Entrypoint: [
        'sh',
        '-c',
        `mkdir -p /databases && touch /databases/${database}
printf '%s\\n' '#!/bin/sh' 'case "$*" in *DROP*) echo "$*" > /dropped; sleep 3600; rm -f /databases/*;; *) ls /databases;; esac' > /usr/local/bin/psql
chmod +x /usr/local/bin/psql
exec sleep 3600`,
      ],
      Cmd: [],
      Labels: { [SERVER_LABEL]: randomUUID(), [KIND_LABEL]: 'postgres' },
    });
    others.push(fake.id);
    await fake.start();
    // The database record of the fake server, as database() writes it for a
    // real one: no fixture makes a server whose drop never answers (ADR 0032).
    await docker.volumes.create({
      Name: `zukhruf-testing-database-${database}`,
      Labels: {
        [RUN_LABEL]: run,
        [DATABASE_LABEL]: database,
        [DATABASE_SERVER_LABEL]: fake.id,
        [KIND_LABEL]: 'postgres',
      },
    });
    const child = await holder(run, settings);
    cleanup.defer(() => killed(child));
    const owned = await object(run);

    await killed(child);

    // Within the grace, one drop that times out, and the expiry pass. The
    // drop hit its limit, so the reaper keeps its container (ADR 0031).
    const kept = await waitFor(
      async () => {
        const [stopped] = await docker.containers.list({
          all: true,
          filters: { label: [`${REAPER_LABEL}=${run}`], status: ['exited'] },
        });
        assert.ok(stopped?.Id !== undefined, 'the reaper kept its container');
        return stopped.Id;
      },
      { signal: t.signal, interval: 100 },
    );
    const { stderr } = await (await docker.containers.find(kept))!.logs();
    const dropped = await fake.exec({ Cmd: ['cat', '/dropped'] });
    assert.match(dropped.stdout, new RegExp(`DROP DATABASE.*${database}`));
    const { stdout } = await fake.exec({ Cmd: ['ls', '/databases'] });
    assert.equal(stdout.trim(), database);
    assert.equal(await exists(owned), false);
    assert.deepEqual(
      stderr.split('\n').filter((line) => line.includes(`server=${fake.id}`)),
      [
        `level=WARN msg="request time limit" call="docker exec ${fake.id} drop ${database}" server=${fake.id} limit=${settings.requestTimeout} run=${run}`,
      ],
    );
    assert.equal((await recordsOfDatabase(database)).length, 1);
  });

  test('a reaper whose creator is gone before any hold removes the run’s objects with no wait for a first holder, and exits', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    await present(REAPER_IMAGE);
    const ids: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await removeRun(run, ids);
    });

    ids.push(await object(run));
    // The reaper of a process that was killed between the start of its
    // reaper and its hold: no holder ever comes, and its creator lease is
    // gone. A first-holder time of an hour fails the test target's limit
    // when the reaper waits it.
    const reaper = await docker.containers.create(
      reaperRequest(
        run,
        { ...quick, firstHolder: 3_600_000 },
        '/var/run/docker.sock',
        directoryParent(docker.host),
        GONE_CREATOR,
      ),
      { name: reaperName(run) },
    );

    await reaper.start();

    await reaperRemoved(t, run, async () =>
      assert.equal(await exists(ids[0]!), false),
    );
  });

  test('a reaper whose socket does not reach its engine exits 1, and the engine does not start it again', async () => {
    const run = randomUUID();
    await present(REAPER_IMAGE);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await removeRun(run);
    });

    // A file of the engine's host that no engine listens on. No holder asks
    // this reaper, so none removes it after its answer.
    const reaper = await docker.containers.create(
      reaperRequest(
        run,
        { ...quick, firstHolder: 0, requestTimeout: 1_000 },
        '/etc/hosts',
        directoryParent(docker.host),
        GONE_CREATOR,
      ),
      { name: reaperName(run) },
    );
    const exited = reaper.wait({ condition: 'next-exit' });
    await reaper.start();
    const { StatusCode } = await exited;
    // A fixed window, longer than the first wait of a restart policy of
    // Docker (100 ms) and the run of the reaper (1 s): a reaper that the engine
    // starts again runs, or waits for its next start, after it.
    await delay(3_000);

    assert.equal(StatusCode, 1);
    assert.deepEqual(
      await docker.containers.list({
        all: true,
        filters: {
          label: [`${REAPER_LABEL}=${run}`],
          status: ['running', 'restarting'],
        },
      }),
      [],
    );
  });

  test('a test process whose hold was cut holds the reaper again at once, and the reaper removes what it creates after that, once it exits', async (t) => {
    await present('alpine:latest');
    const launched = await launcher({});
    const { run } = launched;
    const ids: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await killed(launched.child);
      await removeRun(run, ids);
    });

    launched.go();
    await launched.line();
    const [reaper] = await reapers(run);
    assert.ok(reaper);
    const [cat] = await holdersOf(reaper);
    assert.ok(cat);

    // The engine ends the exec of the hold, as at a break of its connection.
    await (await docker.containers.find(reaper))!.exec({
      Cmd: ['kill', cat],
    });
    await gone(t, async () => {
      const [now] = await reapers(run);
      assert.ok(
        now === undefined || (await holdersOf(now)).some((pid) => pid !== cat),
        'held again, or the reaper is gone',
      );
    });
    launched.send('create');
    ids.push(await launched.line());
    await killed(launched.child);

    await reaperRemoved(t, run, async () =>
      assert.equal(await exists(ids[0]!), false),
    );
  });

  test('a test process whose reaper was removed holds a new reaper at once, and that reaper removes what it creates after that, once it exits', async (t) => {
    await present('alpine:latest');
    const launched = await launcher({});
    const { run } = launched;
    const ids: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await killed(launched.child);
      await removeRun(run, ids);
    });

    launched.go();
    await launched.line();
    const [first] = await reapers(run);
    assert.ok(first);

    await (await docker.containers.find(first))?.remove({ force: true });
    await gone(t, async () => {
      const [now] = await reapers(run);
      assert.ok(now !== undefined && now !== first, 'a new reaper');
      assert.equal((await holdersOf(now)).length, 1);
    });
    launched.send('create');
    ids.push(await launched.line());
    await killed(launched.child);

    await reaperRemoved(t, run, async () =>
      assert.equal(await exists(ids[0]!), false),
    );
  });

  // The engine ends a reaper with its removal at the reaper's own end, and
  // with a stop that its restart policy does not follow.
  void test.each(
    [
      {
        how: 'was removed',
        end: (reaper: Container) => reaper.remove({ force: true }),
      },
      { how: 'stopped', end: (reaper: Container) => reaper.stop({ t: 0 }) },
    ],
    ({ how, end }) =>
      test(
        `a hold whose exec the engine refuses to start, because the reaper ${how} after the exec create, holds a new reaper of the run`,
        {
          skip: docker.host.startsWith('unix://')
            ? false
            : `the relay forwards to a unix:// engine only, not ${docker.host}`,
        },
        async () => {
          const run = randomUUID();
          await using cleanup = new AsyncDisposableStack();
          cleanup.defer(() => removeRun(run));
          let ended: string | undefined;
          await using relay = await refusingRelay(
            docker.host.slice('unix://'.length),
            async (exec) => {
              const { ContainerID } = await execState(exec);
              // The creator lease is held by an exec too.
              if (!(await reapers(run)).includes(ContainerID)) return undefined;
              const reaper = await docker.containers.find(ContainerID);
              assert.ok(reaper);
              await end(reaper);
              ended = ContainerID;
              return ended;
            },
          );
          await using proxy = await EngineProxy.start(`unix://${relay.path}`);
          await using client = await Docker.connect({
            clock: globalThis,
            environment: { DOCKER_HOST: proxy.host },
          });

          await ReaperHold.take(client, engine, run, quick, globalThis);

          assert.equal(relay.refused(), 1);
          assert.ok(ended);
          assert.equal(await exists(ended), false);
          const [next] = await reapers(run);
          assert.ok(next !== undefined && next !== ended, 'a new reaper');
          assert.equal((await holdersOf(next)).length, 1);
        },
      ),
  );

  test('a hold on a reaper that is closing waits until the engine removed it, and holds the next reaper of the run', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    // The re-check passes keep the reaper closing for about 4.5 s.
    const settings = { ...quick, grace: 300, interval: 1_500, passes: 3 };
    const holders: Process[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      for (const child of holders) await killed(child);
      await removeRun(run);
    });

    holders.push(await holder(run, settings));
    const id = await object(run);
    const [closing] = await reapers(run);
    assert.ok(closing);
    await killed(holders[0]!);
    // The first pass removed the run's container: the reaper is closing.
    await gone(t, async () => assert.equal(await exists(id), false));

    holders.push(await holder(run, settings));

    assert.equal(await exists(closing), false);
    const [next] = await reapers(run);
    assert.ok(next, 'the hold is on a new reaper');
    assert.equal((await holdersOf(next)).length, 1);
  });

  test('a hold on a reaper that stays closing past the readiness bound of the hold rejects with the hold’s named error', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    // After its first pass, the reaper keeps its door closed for 10 minutes.
    const closing = { ...quick, grace: 0, passes: 1, interval: 600_000 };
    const readiness = 3_000;
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await removeRun(run);
    });

    const id = await object(run);
    // A holder that ends: the reaper does its first pass and stays closing.
    await killed(await holder(run, closing));
    // The first pass removed the run's container: the reaper is closing.
    await gone(t, async () => assert.equal(await exists(id), false));

    // The bound is real time, so a loaded engine can end it at an earlier
    // step of the hold than the end of the closing reaper (#7267): the test
    // asserts the named error, not the step.
    await assert.rejects(
      ReaperHold.take(
        docker,
        docker.host,
        run,
        { ...quick, readiness },
        globalThis,
      ),
      {
        message: new RegExp(
          `^The hold of the reaper ${reaperName(run)} was not ready within its readiness bound of ${readiness} ms: .+ was still pending after \\d+ ms`,
        ),
      },
    );
  });

  test(
    'a held() that joins the hold a cut hold takes again rejects with the hold’s named error when the bound of that hold ends',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      const readiness = 2_000;
      const clock = createClock();
      await using stack = new AsyncDisposableStack();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await removeRun(run);
      });

      const proxy = stack.use(await EngineProxy.start(engine));
      const client = stack.use(
        await Docker.connect({
          clock: globalThis,
          environment: { DOCKER_HOST: proxy.host },
        }),
      );
      // The first exec create in the reaper is the hold that take() takes. The
      // second is the hold that is taken again after the cut: held here, so
      // that hold is in flight when held() joins it.
      const again = proxy.hold('POST', EXEC, 2, inReaper(run));
      stack.defer(() => again.release());
      const hold = await ReaperHold.take(
        client,
        client.host,
        run,
        { ...quick, readiness },
        clock,
      );
      const [reaper] = await reapers(run);
      assert.ok(reaper);
      const [cat] = await holdersOf(reaper);
      assert.ok(cat);

      // The engine ends the exec of the hold, as at a break of its connection.
      await (await docker.containers.find(reaper))!.exec({
        Cmd: ['kill', cat],
      });
      // The bound of the hold taken again starts when it finds the reaper
      // running, before its exec create.
      await within(again.reached, t.signal, 'the hold taken again');
      clock.tick(readiness / 2);
      const joined = hold.held();
      // The bound of the hold taken again ends here. held() has no bound of
      // its own: it joins the hold.
      clock.tick(readiness / 2);

      await assert.rejects(within(joined, t.signal, 'the end of held()'), {
        message: `The hold of the reaper ${reaperName(run)} was not ready within its readiness bound of ${readiness} ms: the exec of HOLD in the reaper was still pending after ${readiness} ms (before it: the wait for the hold 0 ms, the find of the reaper 0 ms, the inspect of the reaper 0 ms)`,
      });
    },
  );

  test(
    'a hold on a reaper that stays closing ends its wait for the removal of that reaper at the readiness bound: its client leaves the request in flight',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await present('alpine:latest');
      // After its first pass, the reaper keeps its door closed for 10 minutes.
      const closing = { ...quick, grace: 0, passes: 1, interval: 600_000 };
      const readiness = 3_000;
      const clock = createClock();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await removeRun(run);
      });

      const id = await object(run);
      // A holder that ends: the reaper does its first pass and stays closing.
      await killed(await holder(run, closing));
      // The first pass removed the run's container: the reaper is closing.
      await gone(t, async () => assert.equal(await exists(id), false));
      await using stack = new AsyncDisposableStack();
      const proxy = stack.use(await EngineProxy.start(engine));
      const client = stack.use(
        await Docker.connect({
          clock: globalThis,
          environment: { DOCKER_HOST: proxy.host },
        }),
      );
      // The reaper answers `closing` to the exec of the hold. The first
      // inspect after that exec starts is the hold's wait for the removal of
      // the reaper: held here until its client leaves.
      const wait = proxy.hold('GET', /^\/containers\/[^/]+\/json$/, 1, () =>
        proxy.requests.some(({ path }) => /^\/exec\/[^/]+\/start$/.test(path)),
      );
      stack.defer(() => wait.release());
      void wait.left.then(() => wait.release());
      const taking = ReaperHold.take(
        client,
        client.host,
        run,
        { ...quick, readiness },
        clock,
      );
      taking.catch(() => {});
      const held = await within(
        wait.reached,
        t.signal,
        'the wait for the removal of the closing reaper',
      );
      const exec = proxy.requests.findIndex(({ path }) =>
        /^\/exec\/[^/]+\/start$/.test(path),
      );
      assert.ok(
        exec !== -1 && proxy.requests.indexOf(held) > exec,
        'the held inspect comes after the start of the exec of the hold',
      );

      clock.tick(readiness);

      await within(wait.left, t.signal, 'the client leaving that wait');
      await assert.rejects(taking, {
        message: `The hold of the reaper ${reaperName(run)} was not ready within its readiness bound of ${readiness} ms: the end of the closing reaper was still pending after ${readiness} ms (before it: the wait for the hold 0 ms, the find of the reaper 0 ms, the inspect of the reaper 0 ms, the exec of HOLD in the reaper 0 ms, the answer of the reaper 0 ms)`,
      });
    },
  );

  test(
    'a hold past its readiness bound while HOLD waits for the reaper’s check of its socket names that wait',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      const readiness = 2_000;
      const clock = createClock();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await removeRun(run);
      });
      await using stack = new AsyncDisposableStack();
      const proxy = stack.use(await EngineProxy.start(engine));
      const client = stack.use(
        await Docker.connect({
          clock: globalThis,
          environment: { DOCKER_HOST: proxy.host },
        }),
      );
      await ReaperHold.take(client, client.host, run, quick, globalThis);
      const [id] = await reapers(run);
      assert.ok(id);
      // The reaper writes the file of its check once, at its start: with no
      // file, the next HOLD waits.
      await (await docker.containers.find(id))!.exec({
        Cmd: ['rm', '/tmp/bind'],
      });
      const asked = proxy.requests.length;
      const taking = ReaperHold.take(
        client,
        client.host,
        run,
        { ...quick, readiness },
        clock,
      );
      taking.catch(() => {});
      // Moby answers the start of an exec before it starts its process, so a
      // HOLD with a process is past the exec step of the hold.
      await gone(t, async () => {
        const start = proxy.requests
          .slice(asked)
          .find(({ path }) => /^\/exec\/[^/]+\/start$/.test(path));
        assert.ok(start, 'the start of the exec of HOLD');
        const { Pid } = await execState(start.path.split('/')[2]!);
        assert.ok(Pid > 0, 'the process of HOLD');
      });

      clock.tick(readiness);

      await assert.rejects(within(taking, t.signal, 'the end of the hold'), {
        message: `The hold of the reaper ${reaperName(run)} was not ready within its readiness bound of ${readiness} ms: the answer of the reaper was still pending after ${readiness} ms, and HOLD waits for the reaper’s check of its socket (before it: the wait for the hold 0 ms, the find of the reaper 0 ms, the inspect of the reaper 0 ms, the exec of HOLD in the reaper 0 ms)`,
      });
    },
  );

  test(
    'a hold past its readiness bound in the answer of the reaper says that the reads of its state failed, and stays the error of the bound',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      const readiness = 2_000;
      const clock = createClock();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await removeRun(run);
      });
      await using stack = new AsyncDisposableStack();
      const proxy = stack.use(await EngineProxy.start(engine));
      const client = stack.use(
        await Docker.connect({
          clock: globalThis,
          environment: { DOCKER_HOST: proxy.host },
        }),
      );
      await ReaperHold.take(client, client.host, run, quick, globalThis);
      const [id] = await reapers(run);
      assert.ok(id);
      await (await docker.containers.find(id))!.exec({
        Cmd: ['rm', '/tmp/bind'],
      });
      proxy.intercept('GET', /^\/exec\/[^/]+\/json$/, () => {
        throw new Error('the test refuses the inspect of the exec');
      });
      const asked = proxy.requests.length;
      const taking = ReaperHold.take(
        client,
        client.host,
        run,
        { ...quick, readiness },
        clock,
      );
      taking.catch(() => {});
      await gone(t, async () => {
        const start = proxy.requests
          .slice(asked)
          .find(({ path }) => /^\/exec\/[^/]+\/start$/.test(path));
        assert.ok(start, 'the start of the exec of HOLD');
        const { Pid } = await execState(start.path.split('/')[2]!);
        assert.ok(Pid > 0, 'the process of HOLD');
      });

      clock.tick(readiness);

      await assert.rejects(within(taking, t.signal, 'the end of the hold'), {
        message: new RegExp(
          `^The hold of the reaper ${reaperName(run)} was not ready within its readiness bound of ${readiness} ms: the answer of the reaper was still pending after ${readiness} ms, and the reads of the state of HOLD failed: .*the test refuses the inspect of the exec.* \\(before it: `,
        ),
      });
    },
  );

  void test.each(
    [
      { what: 'the creator lease of the reaper', create: 1 },
      { what: 'the reaper', create: 2 },
    ],
    ({ what, create }) =>
      test(
        `a hold whose create of ${what} takes longer than the readiness bound holds once the engine answers`,
        { skip: proxyless },
        async (t) => {
          const run = randomUUID();
          const readiness = 3_000;
          const clock = createClock();
          // The first create is the creator lease, the second the reaper:
          // with both images present, no create fails for a missing image.
          await present(LEASE_IMAGE);
          await present(REAPER_IMAGE);
          await using cleanup = new AsyncDisposableStack();
          cleanup.defer(async () => {
            await removeRun(run);
          });

          await using stack = new AsyncDisposableStack();
          const proxy = stack.use(await EngineProxy.start(engine));
          const client = stack.use(
            await Docker.connect({
              clock: globalThis,
              environment: { DOCKER_HOST: proxy.host },
            }),
          );
          const held = proxy.hold('POST', '/containers/create', create);
          stack.defer(() => held.release());
          const taking = ReaperHold.take(
            client,
            client.host,
            run,
            { ...quick, readiness },
            clock,
          );
          taking.catch(() => {});
          await within(held.reached, t.signal, `the create of ${what}`);

          clock.tick(readiness);
          held.release();

          await within(taking, t.signal, 'the hold');
          const [reaper] = await reapers(run);
          assert.ok(reaper);
          assert.equal((await holdersOf(reaper)).length, 1);
        },
      ),
  );

  test(
    'a holder that comes while a pass of the reaper runs keeps what it creates while it lives',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await present('alpine:latest');
      await using stack = new AsyncDisposableStack();
      const ids = [await object(run)];
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run, ids));

      const proxy = stack.use(await EngineProxy.start(engine));
      // The first list of containers is the reaper's check of its socket
      // (ADR 0020, item 14). The second is the first request of the pass: its
      // list of the run's containers.
      const listing = proxy.hold('GET', '/containers/json', 2);
      stack.defer(() => listing.release());
      const since = Math.floor(Date.now() / 1000) - 1;
      const { id: reaper } = await proxiedReaper(stack, proxy, run, {
        ...quick,
        grace: 0,
        passes: 0,
      });
      await within(listing.reached, t.signal, 'the list of the pass');

      const late = await creator(run, quick);
      cleanup.defer(() => killed(late.child));
      const created = late.line();
      created.catch(() => {});
      const watch = new AbortController();
      const refused = execEvent(reaper, since, 'exec_die', watch.signal);
      refused.catch(() => {});
      await within(
        Promise.race([created, refused]),
        t.signal,
        'a hold or its refusal',
      );
      watch.abort();
      listing.release();
      ids.push(
        await within(created, t.signal, 'the create of the late holder'),
      );
      // The volume list of the pass comes after its removal of the containers.
      await waitFor(
        () =>
          assert.ok(
            proxy.requests.some(
              ({ method, path }) => method === 'GET' && path === '/volumes',
            ),
          ),
        { signal: t.signal, interval: 100 },
      );

      assert.equal(await exists(ids[1]!), true);
      assert.equal(await exists(ids[0]!), false);
    },
  );

  test(
    'a holder that comes during the last pass of the reaper, after its removal of the containers, and then exits, leaves nothing that it created',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await present('alpine:latest');
      await using stack = new AsyncDisposableStack();
      const ids = [await object(run)];
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run, ids));

      const proxy = stack.use(await EngineProxy.start(engine));
      // A pass lists the run's volumes after it removed the run's containers.
      const listing = proxy.hold('GET', '/volumes', 1);
      stack.defer(() => listing.release());
      const since = Math.floor(Date.now() / 1000) - 1;
      const { id: reaper } = await proxiedReaper(stack, proxy, run, {
        ...quick,
        grace: 0,
        passes: 0,
      });
      await within(listing.reached, t.signal, 'the volume list of the pass');

      const late = await creator(run, quick);
      cleanup.defer(() => killed(late.child));
      const created = late.line();
      created.catch(() => {});
      const watch = new AbortController();
      const refused = execEvent(reaper, since, 'exec_die', watch.signal);
      refused.catch(() => {});
      await within(
        Promise.race([created, refused]),
        t.signal,
        'a hold or its refusal',
      );
      watch.abort();
      listing.release();
      ids.push(
        await within(created, t.signal, 'the create of the late holder'),
      );
      await killed(late.child);

      await reaperRemoved(t, run, async () =>
        assert.equal(await exists(ids[1]!), false),
      );
    },
  );

  test(
    'a reaper that finds the sweep lease of an expired shared server taken on each of its sweepTries keeps that server and ends once',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      const fingerprint = randomUUID();
      const lease = sweepLease(fingerprint);
      const sweepTries = 3;
      await using stack = new AsyncDisposableStack();
      const others = [lease];
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run, others));

      await present('alpine:latest');
      await present('busybox:1.37.0');
      const shared = await docker.containers.create({
        Image: 'alpine:latest',
        Cmd: ['sleep', '3600'],
        Labels: { [SERVER_LABEL]: fingerprint },
      });
      const server = shared.id;
      others.unshift(server);
      await shared.start();
      // The reaper reads the age of a server in whole seconds of the engine's
      // clock: a server is older than a TTL of 1 ms from the next second on.
      const { Created } = await shared.inspect();
      assert.ok(Created !== undefined, 'the server has its creation time');
      const born = Math.floor(Date.parse(Created) / 1000);
      await waitFor(
        async () => {
          const { stdout } = await shared.exec({
            Cmd: ['date', '-u', '+%s'],
          });
          assert.ok(Number(stdout.trim()) > born, 'the server is 1 s old');
        },
        { signal: t.signal, interval: 200 },
      );
      const proxy = stack.use(await EngineProxy.start(engine));
      // Another holder of the sweep lease, such as a reaper of another run,
      // takes it again before each rename of the reaper under test, and lets
      // it go when that reaper looks for its end. The sweep lease of each
      // other shared server is refused, so the test keeps them all.
      proxy.sweepOnly([fingerprint]);
      const events: ('try' | 'gone')[] = [];
      // The removal of the holder. It starts at the first inspect of the lease
      // after the Conflict, and never runs inside that inspect: the reaper
      // bounds each request by its requestTimeout, and polls until the lease
      // is gone.
      let removal: Promise<void> | undefined;
      proxy.intercept('POST', /^\/containers\/[^/]+\/rename$/, async () => {
        await removal;
        removal = undefined;
        events.push('try');
        if ((await docker.containers.find(lease)) !== undefined) return;
        const taken = await docker.containers.create(
          {
            Image: 'busybox:1.37.0',
            Entrypoint: ['cat'],
            Cmd: [],
            OpenStdin: true,
          },
          { name: lease },
        );
        await taken.start();
      });
      proxy.intercept('GET', `/containers/${lease}/json`, () => {
        removal ??= (async () => {
          const taken = await docker.containers.find(lease);
          if (taken === undefined) return;
          await taken.remove({ force: true });
          events.push('gone');
        })();
      });

      const { finished } = await proxiedReaper(stack, proxy, run, {
        ...quick,
        grace: 0,
        passes: 0,
        serverTtl: 1,
        sweepTries,
      });

      await within(finished, t.signal, 'the end of the reaper');
      await removal;
      assert.deepEqual(
        events,
        Array.from({ length: sweepTries }, () => ['try', 'gone']).flat(),
      );
      assert.equal(await exists(server), true);
    },
  );

  test(
    'a reaper removes each stopped reaper that is older than keptTtl, and keeps a younger stopped reaper, a created reaper, a reaper that runs, and a reaper that starts again before its removal',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await present('alpine:latest');
      await using stack = new AsyncDisposableStack();
      const others: string[] = [];
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run, others));
      const keptTtl = 10_000;
      const reaperOf = async (cmd: string[]) => {
        const container = await docker.containers.create({
          Image: 'alpine:latest',
          Cmd: cmd,
          Labels: { [REAPER_LABEL]: randomUUID() },
        });
        others.push(container.id);
        return container;
      };

      const old = await staleReaper(randomUUID());
      others.push(old);
      const created = await reaperOf(['sleep', '3600']);
      const live = await reaperOf(['sleep', '3600']);
      await live.start();
      const restarted = await reaperOf(['sleep', '3600']);
      await restarted.start();
      await restarted.kill();
      await restarted.wait({ condition: 'not-running' });
      // The reaper reads the age of a reaper in whole seconds of the engine's
      // clock: these are older than keptTtl from the next second on.
      await delay(keptTtl + 1_100);
      const proxy = stack.use(await EngineProxy.start(engine));
      // The fifth list of containers is the reaper's list of stopped reapers,
      // after the check of its socket, the two lists of its pass and the list
      // of its expiry pass. The young reaper is made while that list waits, so
      // it is younger than keptTtl however long the reaper took to get there
      // (#5635: a loaded engine took longer than keptTtl).
      const stopped = proxy.hold('GET', '/containers/json', 5);
      stack.defer(() => stopped.release());
      // keptTtl expires each stopped reaper of the engine older than 10 s,
      // such as a kept reaper of another session. The proxy refuses the
      // removal of each reaper but those of the test and the reaper under
      // test. It starts `restarted` before the engine gets its removal, as the
      // engine does with a reaper that it starts again between the list of
      // stopped reapers and the removal.
      const ours = new Set([old, created.id, live.id, restarted.id]);
      proxy.intercept('DELETE', /^\/containers\/[^/]+$/, async ({ path }) => {
        const target = await docker.containers.inspect(
          decodeURIComponent(path.slice('/containers/'.length)),
        );
        const owner = target?.Config?.Labels?.[REAPER_LABEL];
        if (owner === undefined || owner === run) return;
        if (target?.Id === restarted.id) await restarted.start();
        if (target?.Id !== undefined && ours.has(target.Id)) return;
        throw new Error('The test keeps each other reaper.');
      });

      const { finished } = await proxiedReaper(stack, proxy, run, {
        ...quick,
        grace: 0,
        passes: 0,
        keptTtl,
      });
      await within(stopped.reached, t.signal, 'the list of stopped reapers');
      const young = await staleReaper(randomUUID());
      others.push(young);
      ours.add(young);
      stopped.release();

      await within(finished, t.signal, 'the end of the reaper');
      assert.deepEqual(
        {
          old: await exists(old),
          young: await exists(young),
          created: await exists(created.id),
          live: await exists(live.id),
          restarted: await exists(restarted.id),
        },
        { old: false, young: true, created: true, live: true, restarted: true },
      );
    },
  );

  test(
    'a reaper whose list of the shared servers hits its request time limit keeps its stopped container with a line that names the list and no line that names a server',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await using stack = new AsyncDisposableStack();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run));

      const proxy = stack.use(await EngineProxy.start(engine));
      // The lists of containers of a reaper: the check of its socket, the
      // list of the run's containers, and the list of the shared servers.
      const servers = proxy.hold('GET', '/containers/json', 3);
      stack.defer(() => servers.release());
      // The shipped request time limit: the held list reaches it whatever the
      // load, and each other call of the reaper may reach it too on a loaded
      // engine, so the test asserts the line of the held list and no line of a
      // server, not the whole set of lines (#7450).
      const settings = { ...quick, grace: 0, passes: 0 };
      const { id, finished } = await proxiedReaper(stack, proxy, run, settings);

      // The watchdog of the reaper killed the held list: its client left.
      await within(servers.left, t.signal, 'the end of the held list');
      assert.equal(
        await within(finished, t.signal, 'the end of the reaper'),
        'kept',
      );
      const { stderr } = await (await docker.containers.find(id))!.logs();
      const limits = stderr
        .split('\n')
        .filter((line) => line.includes('msg="request time limit"'));

      assert.ok(
        limits.includes(
          `level=WARN msg="request time limit" call="docker ps" limit=${settings.requestTimeout} run=${run}`,
        ),
        `a line names the list:\n${stderr}`,
      );
      assert.deepEqual(
        limits.filter((line) => line.includes(' server=')),
        [],
      );
    },
  );

  test('a reaper whose shared server is removed while it drops the run’s database in it removes the run’s containers, writes no line of a request time limit, and ends once', async (t) => {
    const run = randomUUID();
    const database = `test_${run.replaceAll('-', '')}_0123456789abcdef`;
    // No request time limit ends the drop: only the removal of its server does.
    const settings = {
      ...quick,
      grace: 100,
      passes: 0,
      requestTimeout: 600_000,
    };
    const others: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run, others));

    await present('alpine:latest');
    // A shared Postgres server whose psql writes the command of a drop to
    // /dropped and never ends it.
    const fake = await docker.containers.create({
      Image: 'alpine:latest',
      Entrypoint: [
        'sh',
        '-c',
        `mkdir -p /databases && touch /databases/${database}
printf '%s\\n' '#!/bin/sh' 'case "$*" in *DROP*) echo "$*" > /dropped; exec sleep 3600;; *) ls /databases;; esac' > /usr/local/bin/psql
chmod +x /usr/local/bin/psql
exec sleep 3600`,
      ],
      Cmd: [],
      Labels: { [SERVER_LABEL]: randomUUID(), [KIND_LABEL]: 'postgres' },
    });
    others.push(fake.id);
    await fake.start();
    // The database record of the fake server, as database() writes it for a
    // real one: no fixture makes a server whose drop never ends (ADR 0032).
    await docker.volumes.create({
      Name: `zukhruf-testing-database-${database}`,
      Labels: {
        [RUN_LABEL]: run,
        [DATABASE_LABEL]: database,
        [DATABASE_SERVER_LABEL]: fake.id,
        [KIND_LABEL]: 'postgres',
      },
    });
    const since = Math.floor(Date.now() / 1000) - 1;
    const ended = endedOnce(run, since);
    ended.catch(() => {});
    const child = await holder(run, settings);
    cleanup.defer(() => killed(child));
    const owned = await object(run);
    const reaper = await docker.containers.find(reaperName(run));
    assert.ok(reaper);
    // The reaper removes itself, and its logs with it: the test reads them
    // while it runs. docker exec exits 137 when its container is removed
    // during the call, as a call that the limit killed does.
    const logged = (async () => {
      const decoder = new TextDecoder();
      let stderr = '';
      for await (const { stream, data } of reaper.followLogs())
        if (stream === 'stderr')
          stderr += decoder.decode(data, { stream: true });
      return stderr;
    })();
    logged.catch(() => {});
    await killed(child);
    await waitFor(
      async () => {
        const dropped = await fake.exec({ Cmd: ['cat', '/dropped'] });
        assert.match(dropped.stdout, new RegExp(`DROP DATABASE.*${database}`));
      },
      { signal: t.signal, interval: 100 },
    );

    await fake.remove({ force: true, v: true });

    assert.equal(
      await within(ended, t.signal, 'the end of the reaper'),
      'removed',
    );
    assert.equal(await exists(owned), false);
    assert.deepEqual(
      (await logged)
        .split('\n')
        .filter((line) => line.includes('msg="request time limit"')),
      [],
    );
  });

  test(
    'a holder whose test process is killed before the reaper checked its socket ends its exec, and leaves no cat in the reaper',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await using stack = new AsyncDisposableStack();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run));

      const proxy = stack.use(await EngineProxy.start(engine));
      // The first list of containers is the reaper's check of its socket
      // (ADR 0020, item 14): held here, so a holder waits for its result. No
      // request time limit ends that check.
      const check = proxy.hold('GET', '/containers/json', 1);
      stack.defer(() => check.release());
      const since = Math.floor(Date.now() / 1000) - 1;
      const { id: reaper } = await proxiedReaper(stack, proxy, run, {
        ...quick,
        requestTimeout: 600_000,
      });
      await within(check.reached, t.signal, 'the check of the socket');
      const watch = new AbortController();
      stack.defer(() => watch.abort());
      const started = execEvent(reaper, since, 'exec_start', watch.signal);
      started.catch(() => {});
      const owner = await program(`
        const docker = await Docker.connect({ clock: globalThis, environment: process.env });
        await ReaperHold.take(docker, docker.host, ${JSON.stringify(run)}, ${JSON.stringify(quick)}, globalThis);
      `);
      cleanup.defer(() => killed(owner.child));
      const hold = await within(started, t.signal, 'the exec of the hold');

      await killed(owner.child);

      await within(
        execEvent(reaper, since, 'exec_die', t.signal, hold),
        t.signal,
        'the end of the exec of the hold',
      );
      assert.deepEqual(await holdersOf(reaper), []);
    },
  );

  test('a hold of a run whose reaper ended and was never removed holds a new reaper', async () => {
    const run = randomUUID();
    await present('alpine:latest');
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run));

    const stale = await staleReaper(run);

    const child = await holder(run, quick);
    cleanup.defer(() => killed(child));

    const [next] = await reapers(run);
    assert.ok(next);
    assert.notEqual(next, stale);
    assert.equal((await holdersOf(next)).length, 1);
  });

  test('the entry of a reaper in the engine’s list of containers carries none of its script', async () => {
    const run = randomUUID();
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run));

    const child = await holder(run, quick);
    cleanup.defer(() => killed(child));

    // Each reaper lists every stopped reaper of the engine at its end, so
    // the size of an entry is paid once for each kept reaper (#7525).
    const [entry] = await docker.containers.list({
      all: true,
      filters: { label: [`${REAPER_LABEL}=${run}`] },
    });
    assert.ok(entry?.Command !== undefined, 'the engine lists a command');
    assert.doesNotMatch(entry.Command, /\n/);
    assert.ok(
      Buffer.byteLength(JSON.stringify(entry)) < 4_096,
      `the entry has ${Buffer.byteLength(JSON.stringify(entry))} bytes`,
    );
  });

  test('defaults() in a run holds the run’s reaper and gives the run’s labels', async (t) => {
    const launched = await launcher({});
    const { run } = launched;
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await killed(launched.child);
      await removeRun(run);
      await gone(t, async () => assert.deepEqual(await reapers(run), []));
    });

    launched.go();
    const labels: unknown = JSON.parse(await launched.line());

    assert.deepEqual(labels, { [RUN_LABEL]: run });
    const [reaper] = await reapers(run);
    assert.ok(reaper, 'defaults() holds a reaper');
    assert.equal((await holdersOf(reaper)).length, 1);
  });

  test('the reaper of a run removes the directory of its killed test process, with no later run', async (t) => {
    await present('alpine:latest');
    const maker = await directoryMaker('');
    const { run } = maker;
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await killed(maker.child);
      await removeRun(run);
    });

    maker.go();
    const path = await maker.line();
    const made = await onEngineHost(path);
    await killed(maker.child);

    assert.equal(made, true);
    await gone(t, async () => assert.equal(await onEngineHost(path), false));
  });

  test('the reaper of a run removes a directory of its killed test process that holds a folder a container made chmod 000', async (t) => {
    await present('alpine:latest');
    const maker = await directoryMaker(
      `const locked = await testbed.run({
      Image: 'alpine:latest',
      Cmd: ['sh', '-c', 'mkdir -p /fixture/locked/inner && echo owned > /fixture/locked/inner/file.txt && chmod 000 /fixture/locked && stat -c %a /fixture/locked'],
      HostConfig: { Mounts: [{ Type: 'bind', Source: directory.path, Target: '/fixture' }] },
    });
    if (locked.exitCode !== 0 || locked.stdout.trim() !== '0') throw new Error(\`The container did not lock the folder: \${locked.output}\`);`,
    );
    const { run } = maker;
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await killed(maker.child);
      await removeRun(run);
    });

    maker.go();
    const path = await maker.line();
    const made = await onEngineHost(path);
    await killed(maker.child);

    assert.equal(made, true);
    await gone(t, async () => assert.equal(await onEngineHost(path), false));
  });

  test('the reaper of a run keeps the directory of its killed test process while another holder of the run lives, and removes it after that holder ended', async (t) => {
    await present('alpine:latest');
    const maker = await directoryMaker('');
    const { run } = maker;
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await killed(maker.child);
      await removeRun(run);
    });
    maker.go();
    const path = await maker.line();
    // Another holder of the run, as a test process holds its run's reaper.
    const other = await holder(run, REAPER_DEFAULTS);
    cleanup.defer(() => killed(other));

    await killed(maker.child);
    // A fixed window, longer than the grace and each pass of the reaper of a
    // testbed: the test proves that the reaper removed nothing while the
    // other holder lives.
    const { grace, interval, passes } = REAPER_DEFAULTS;
    await delay(grace + interval * passes + 2_000);
    const keptWhileOneLives = await onEngineHost(path);
    await killed(other);

    assert.equal(keptWhileOneLives, true);
    await gone(t, async () => assert.equal(await onEngineHost(path), false));
  });

  test(
    'a process killed while database() writes the record of its database leaves no database of its run on the server',
    { skip: proxyless },
    async (t) => {
      const scope = { [SCOPE_LABEL]: randomUUID() };
      await using stack = new AsyncDisposableStack();
      const others: string[] = [];
      await using cleanup = new AsyncDisposableStack();
      // The server of the test, through a database of this process's run.
      await using own = await new Postgres({
        environment: process.env,
        labels: scope,
      }).database();
      others.push(own.containerId);
      const proxy = stack.use(await EngineProxy.start(engine));
      // The create of the record waits until the process that asked for it
      // is gone, and then never reaches the engine.
      const recording = Promise.withResolvers<'recording'>();
      proxy.intercept('POST', '/volumes/create', async ({ body }, left) => {
        const { Labels = {} }: { Labels?: Record<string, string> } =
          JSON.parse(body);
        if (!(DATABASE_LABEL in Labels)) return;
        recording.resolve('recording');
        if (!left.aborted) await once(left, 'abort');
        throw new Error('The process that asked for the record is gone.');
      });
      const worker = await taker(proxied(proxy), scope);
      cleanup.defer(() => killed(worker.child));
      const { run } = worker;
      cleanup.defer(() => removeRun(run, others));
      const first = await holder(run, quick);
      cleanup.defer(() => killed(first));

      worker.go();
      const created = worker.line();
      created.catch(() => {});
      assert.equal(
        await within(
          Promise.race([recording.promise, created]),
          t.signal,
          'the record or the database',
        ),
        'recording',
        'the database exists only after its record',
      );
      await killed(worker.child);

      assert.deepEqual(await databasesOf(own, run), []);
    },
  );

  test(
    'a reaper drops the database that its run recorded and makes no exec in any other shared server',
    { skip: proxyless },
    async (t) => {
      const scope = { [SCOPE_LABEL]: randomUUID() };
      await present('alpine:latest');
      await using stack = new AsyncDisposableStack();
      const others: string[] = [];
      await using cleanup = new AsyncDisposableStack();
      await using own = await new Postgres({
        environment: process.env,
        labels: scope,
      }).database();
      others.push(own.containerId);
      // A shared MySQL server of another process, which the run never used.
      const starting = await docker.containers.create({
        Image: 'alpine:latest',
        Cmd: ['sleep', '3600'],
        Labels: {
          [SERVER_LABEL]: randomUUID(),
          [KIND_LABEL]: 'mysql',
          ...scope,
        },
        Env: ['MYSQL_ROOT_PASSWORD=testpassword'],
      });
      others.push(starting.id);
      await starting.start();
      const proxy = stack.use(await EngineProxy.start(engine));
      // The reaper's first list is the check of its socket (ADR 0020, item
      // 14). It waits for no first holder, so the worker's hold comes first.
      const check = proxy.hold('GET', '/containers/json', 1);
      stack.defer(() => check.release());
      const worker = await taker({}, scope);
      cleanup.defer(() => killed(worker.child));
      const { run } = worker;
      cleanup.defer(() => removeRun(run, others));
      const since = Math.floor(Date.now() / 1000) - 1;
      const { id: reaper, finished } = await proxiedReaper(
        stack,
        proxy,
        run,
        quick,
      );
      await within(check.reached, t.signal, 'the check of the socket');
      const watch = new AbortController();
      const holding = execEvent(reaper, since, 'exec_start', watch.signal);
      holding.catch(() => {});
      worker.go();
      await within(holding, t.signal, 'the hold of the worker');
      watch.abort();
      check.release();
      const { database } = JSON.parse(
        await within(worker.line(), t.signal, 'the database of the worker'),
      );

      await killed(worker.child);

      assert.equal(
        await within(finished, t.signal, 'the end of the reaper'),
        'removed',
      );
      assert.deepEqual(await databasesOf(own, run), []);
      const servers = proxy.requests.flatMap(({ method, path }) => {
        const exec = /^\/containers\/([^/]+)\/exec$/.exec(path);
        return method === 'POST' && exec !== null ? [exec[1]] : [];
      });
      assert.ok(
        servers.length > 0,
        `the reaper dropped ${database} through the proxy`,
      );
      assert.deepEqual(new Set(servers), new Set([own.containerId]));
    },
  );

  test('a reaper keeps the record of a database whose drop fails, and the next reaper of its run drops that database', async (t) => {
    const scope = { [SCOPE_LABEL]: randomUUID() };
    const others: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    await using own = await new Postgres({
      environment: process.env,
      labels: scope,
    }).database();
    others.push(own.containerId);
    const worker = await taker({}, scope);
    const { run } = worker;
    cleanup.defer(() => removeRun(run, others));
    cleanup.defer(() => killed(worker.child));
    const first = await holder(run, quick);
    cleanup.defer(() => killed(first));
    worker.go();
    const { database } = JSON.parse(
      await within(worker.line(), t.signal, 'the database of the worker'),
    );
    await killed(worker.child);
    const server = await docker.containers.find(own.containerId);
    assert.ok(server);

    // A paused server refuses each exec, so the drop fails.
    await server.pause();
    try {
      await killed(first);
      await reaperRemoved(t, run, async () => {});
    } finally {
      await server.unpause();
    }

    assert.equal((await recordsOfDatabase(database)).length, 1);
    assert.deepEqual(await databasesOf(own, run), [database]);
    const next = await holder(run, quick);
    cleanup.defer(() => killed(next));
    await killed(next);
    await reaperRemoved(t, run, async () =>
      assert.deepEqual(await databasesOf(own, run), []),
    );
    assert.deepEqual(await recordsOfDatabase(database), []);
  });

  test('a reaper removes the record of a database whose server is gone', async (t) => {
    const scope = { [SCOPE_LABEL]: randomUUID() };
    const others: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    const worker = await taker({}, scope);
    const { run } = worker;
    cleanup.defer(() => removeRun(run, others));
    cleanup.defer(() => killed(worker.child));
    const first = await holder(run, quick);
    cleanup.defer(() => killed(first));
    worker.go();
    const { database, server } = JSON.parse(
      await within(worker.line(), t.signal, 'the database of the worker'),
    );
    others.push(server);
    assert.equal((await recordsOfDatabase(database)).length, 1);
    await killed(worker.child);

    await (
      await docker.containers.find(server)
    )?.remove({
      force: true,
      v: true,
    });
    await killed(first);

    await reaperRemoved(t, run, async () => {});
    assert.deepEqual(await recordsOfDatabase(database), []);
  });

  test('a reaper removes each database record, of any run, whose server is gone, and keeps each record of a server that exists, of its own run and of another run', async (t) => {
    const run = randomUUID();
    const other = randomUUID();
    const others: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(other));
    cleanup.defer(() => removeRun(run, others));
    await present('alpine:latest');
    await present(REAPER_IMAGE);
    // A shared Postgres server with no psql: the drop of the run's own
    // record in it fails, so that record stays through the run's pass.
    const live = await docker.containers.create({
      Image: 'alpine:latest',
      Cmd: ['sleep', '3600'],
      Labels: { [SERVER_LABEL]: randomUUID(), [KIND_LABEL]: 'postgres' },
    });
    others.push(live.id);
    await live.start();
    const removed = await docker.containers.create({
      Image: 'alpine:latest',
      Cmd: ['true'],
    });
    await removed.remove({ force: true });
    // The records of databases on these servers, as database() writes them
    // (ADR 0032): no fixture leaves a record of another run whose reaper
    // never comes back.
    const record = async (owner: string, server: string) => {
      const database = `test_${owner.replaceAll('-', '')}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
      const name = `zukhruf-testing-database-${database}`;
      await docker.volumes.create({
        Name: name,
        Labels: {
          [RUN_LABEL]: owner,
          [DATABASE_LABEL]: database,
          [DATABASE_SERVER_LABEL]: server,
          [KIND_LABEL]: 'postgres',
        },
      });
      return name;
    };
    const orphan = await record(other, removed.id);
    const otherLive = await record(other, live.id);
    const ownLive = await record(run, live.id);
    const reaper = await docker.containers.create(
      reaperRequest(
        run,
        { ...quick, passes: 0 },
        '/var/run/docker.sock',
        directoryParent(docker.host),
        GONE_CREATOR,
      ),
      { name: reaperName(run) },
    );

    await reaper.start();

    await reaperRemoved(t, run, async () => {});
    assert.deepEqual(
      {
        orphan: await volumeExists(orphan),
        otherLive: await volumeExists(otherLive),
        ownLive: await volumeExists(ownLive),
      },
      { orphan: false, otherLive: true, ownLive: true },
    );
  });

  test('a reaper removes each lease, of any kind and any run, that stayed created for longer than the lease patience, and keeps a younger one (#7238)', async (t) => {
    const run = randomUUID();
    const other = randomUUID();
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(other));
    cleanup.defer(() => removeRun(run));
    await present(LEASE_IMAGE);
    await present(REAPER_IMAGE);
    // A patience that the younger lease does not reach before the reaper's
    // look, also on a loaded engine, where a list of every container can
    // take longer than the shipped request time limit (#7238).
    const settings = {
      ...quick,
      leasePatience: 30_000,
      requestTimeout: 60_000,
    };
    // A creator lease as DockerLeases.hold() creates it, and a sweep lease as
    // the script of a reaper creates it, whose process died before the start:
    // no reaper ever comes for them.
    const creator = { [RUN_LABEL]: other, [LEASE_KIND_LABEL]: 'creator' };
    const sweep = { [LEASE_KIND_LABEL]: 'sweep' };
    const lease = (Labels: Record<string, string>) =>
      docker.containers.create({
        Image: LEASE_IMAGE,
        Cmd: ['cat'],
        OpenStdin: true,
        StdinOnce: true,
        Labels,
        HostConfig: { AutoRemove: true },
      });
    const abandoned = await lease(creator);
    await using swept = await lease(sweep);
    await delay(settings.leasePatience + 2_000);
    const young = await lease(creator);
    const reaper = await docker.containers.create(
      reaperRequest(
        run,
        settings,
        '/var/run/docker.sock',
        directoryParent(docker.host),
        GONE_CREATOR,
      ),
      { name: reaperName(run) },
    );

    await reaper.start();

    await reaperRemoved(t, run, async () => {});
    assert.deepEqual(
      {
        abandoned: await exists(abandoned.id),
        swept: await exists(swept.id),
        young: await exists(young.id),
      },
      { abandoned: false, swept: false, young: true },
    );
  });

  // Each kind drops with its own client and SQL. The disposal of a SQL Server
  // database drops it through mssql, over a connection of its own to master
  // (ADR 0052): no exec of the engine carries that drop.
  void test.each(
    [
      {
        name: 'postgres',
        fixture: 'Postgres',
        module: '../databases/postgres.ts',
        drops: 'by an exec',
      },
      {
        name: 'mysql',
        fixture: 'Mysql',
        module: '../databases/mysql.ts',
        drops: 'by an exec',
      },
      {
        name: 'mariadb',
        fixture: 'Mariadb',
        module: '../databases/mariadb.ts',
        drops: 'by an exec',
      },
      {
        name: 'sqlserver',
        fixture: 'SqlServer',
        module: '../databases/sqlserver.ts',
        drops: 'over a connection',
      },
    ] as const,
    (fixture) =>
      test(
        `a reaper removes the record of a database that its process dropped and was killed before it removed the record (${fixture.name})`,
        { skip: proxyless },
        async (t) => {
          const scope = { [SCOPE_LABEL]: randomUUID() };
          await using stack = new AsyncDisposableStack();
          const others: string[] = [];
          await using cleanup = new AsyncDisposableStack();
          const proxy = stack.use(await EngineProxy.start(engine));
          // The removal of the record waits until its process is gone, and
          // then never reaches the engine.
          const removing = Promise.withResolvers<'removing'>();
          proxy.intercept('DELETE', /^\/volumes\//, async (_request, left) => {
            removing.resolve('removing');
            if (!left.aborted) await once(left, 'abort');
            throw new Error('The process that removes the record is gone.');
          });
          const worker = await taker(
            proxied(proxy),
            scope,
            'handle[Symbol.asyncDispose]()',
            fixture,
          );
          cleanup.defer(() => killed(worker.child));
          const { run } = worker;
          cleanup.defer(() => removeRun(run, others));
          const first = await holder(run, quick);
          cleanup.defer(() => killed(first));
          worker.go();
          const { database, server } = JSON.parse(
            await within(worker.line(), t.signal, 'the database of the worker'),
          );
          others.push(server);
          const disposed = worker.line();
          disposed.catch(() => {});
          assert.equal(
            await within(
              Promise.race([removing.promise, disposed]),
              t.signal,
              'the removal of the record',
            ),
            'removing',
            'the disposal removes the record',
          );
          if (fixture.drops === 'over a connection') {
            // The proxy holds the removal of the record: the server has no
            // database of that name at this moment.
            const container = await docker.containers.find(server);
            assert.ok(container);
            const password = (await container.inspect()).Config?.Env?.find(
              (variable) => variable.startsWith('MSSQL_SA_PASSWORD='),
            )?.slice('MSSQL_SA_PASSWORD='.length);
            assert.ok(password !== undefined, 'the server has its password');
            const { exitCode, stdout, output } = await container.exec({
              Cmd: [
                '/opt/mssql-tools18/bin/sqlcmd',
                '-C',
                '-S',
                'localhost',
                '-U',
                'sa',
                '-P',
                password,
                '-b',
                '-h',
                '-1',
                '-W',
                '-Q',
                `SET NOCOUNT ON; SELECT DB_ID('${database}')`,
              ],
            });
            assert.equal(exitCode, 0, output);
            assert.equal(
              stdout.trim(),
              'NULL',
              `the disposal dropped ${database} before it removed the record`,
            );
          }
          await killed(worker.child);
          assert.equal((await recordsOfDatabase(database)).length, 1);
          if (fixture.drops === 'by an exec') {
            const removal = proxy.requests.findIndex(
              ({ method, path }) =>
                method === 'DELETE' && path.startsWith('/volumes/'),
            );
            assert.ok(
              proxy.requests
                .slice(0, removal)
                .some(
                  ({ method, path, body }) =>
                    method === 'POST' &&
                    path === `/containers/${server}/exec` &&
                    body.includes('DROP DATABASE'),
                ),
              `the disposal dropped ${database} before it removed the record`,
            );
          }

          await killed(first);

          await reaperRemoved(t, run, async () => {});
          assert.deepEqual(await recordsOfDatabase(database), []);
        },
      ),
  );

  // A first-holder time of an hour: a reaper that waits it fails the limit of
  // the test target, and one that waits for its creator ends in seconds.
  const creatorTimeout = { ...quick, firstHolder: 3_600_000 };

  test(
    'a test process killed after it created its run’s reaper and before its hold leaves a reaper that removes itself with no wait for a first holder',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await present('alpine:latest');
      await using stack = new AsyncDisposableStack();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run));
      const owned = await object(run);
      const proxy = stack.use(await EngineProxy.start(engine));
      // The hold of the process waits until the process is gone, and then
      // never reaches the engine.
      const holding = Promise.withResolvers<void>();
      proxy.intercept('POST', EXEC, async (request, left) => {
        if (!(await inReaper(run)(request))) return;
        holding.resolve();
        if (!left.aborted) await once(left, 'abort');
        throw new Error('The process that holds is gone.');
      });
      const worker = await program(
        `
        const docker = await Docker.connect({ clock: globalThis, environment: process.env });
        await ReaperHold.take(docker, docker.host, ${JSON.stringify(run)}, ${JSON.stringify(creatorTimeout)}, globalThis);
      `,
        { ...process.env, ...proxied(proxy) },
      );
      cleanup.defer(() => killed(worker.child));
      await within(holding.promise, t.signal, 'the hold of the process');

      await killed(worker.child);

      await reaperRemoved(t, run, async () =>
        assert.equal(await exists(owned), false),
      );
    },
  );

  test(
    'a reaper that its creator left created, and that another process starts after the creator died, removes itself with no wait for a first holder',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await present('alpine:latest');
      await using stack = new AsyncDisposableStack();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run));
      const owned = await object(run);
      const proxy = stack.use(await EngineProxy.start(engine));
      // The first start of the process is the start of its creator lease, and
      // the second the start of its reaper. That one waits until the process
      // is gone, and then never reaches the engine.
      const starting = Promise.withResolvers<void>();
      let starts = 0;
      proxy.intercept(
        'POST',
        /^\/containers\/[^/]+\/start$/,
        async (_request, left) => {
          starts += 1;
          if (starts !== 2) return;
          starting.resolve();
          if (!left.aborted) await once(left, 'abort');
          throw new Error('The process that starts its reaper is gone.');
        },
      );
      const worker = await program(
        `
        const docker = await Docker.connect({ clock: globalThis, environment: process.env });
        await ReaperHold.take(docker, docker.host, ${JSON.stringify(run)}, ${JSON.stringify(creatorTimeout)}, globalThis);
      `,
        { ...process.env, ...proxied(proxy) },
      );
      cleanup.defer(() => killed(worker.child));
      await within(starting.promise, t.signal, 'the start of the reaper');
      await killed(worker.child);
      const reaper = await docker.containers.find(reaperName(run));
      assert.ok(reaper, 'the creator left its reaper created');

      await reaper.start();

      await reaperRemoved(t, run, async () =>
        assert.equal(await exists(owned), false),
      );
    },
  );

  test(
    'the process that creates its run’s reaper takes one creator lease and leaves none once it holds and its release ended, and a process that finds the reaper takes none',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      const holders: Process[] = [];
      await using stack = new AsyncDisposableStack();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        for (const child of holders) await killed(child);
        await removeRun(run);
      });
      const proxy = stack.use(await EngineProxy.start(engine));
      const env = { ...process.env, ...proxied(proxy) };

      holders.push(await holder(run, quick, env));
      holders.push(await holder(run, quick, env));

      const leases = proxy.requests.filter(({ method, path, body }) => {
        if (method !== 'POST' || path !== '/containers/create') return false;
        const { Labels = {} }: { Labels?: Record<string, string> } =
          JSON.parse(body);
        return Labels[LEASE_KIND_LABEL] === 'creator';
      });
      assert.equal(leases.length, 1);
      // The release of the creator lease runs beside the hold (#7894).
      await waitFor(
        async () => {
          assert.deepEqual(
            await docker.containers.list({
              all: true,
              filters: {
                label: [`${LEASE_KIND_LABEL}=creator`, `${RUN_LABEL}=${run}`],
              },
            }),
            [],
          );
        },
        { signal: t.signal, interval: 100 },
      );
    },
  );

  test(
    'a hold whose client is disposed while the engine has not answered the release of its creator lease ends with no error',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await removeRun(run);
      });
      await using stack = new AsyncDisposableStack();
      const proxy = stack.use(await EngineProxy.start(engine));
      const client = await Docker.connect({
        clock: globalThis,
        environment: { DOCKER_HOST: proxy.host },
      });
      stack.use(client);
      // The first removal of a hold that creates the reaper is the release of its creator lease.
      const removal = proxy.hold('DELETE', /^\/containers\/[^/]+$/, 1);
      stack.defer(() => removal.release());
      const hold = await within(
        ReaperHold.take(client, client.host, run, quick, globalThis),
        t.signal,
        'the hold',
      );
      await within(
        removal.reached,
        t.signal,
        'the release of the creator lease',
      );

      // The disposal ends the attach of the lease, so the engine removes it.
      await client[Symbol.asyncDispose]();

      await within(hold.ended(), t.signal, 'the end of the hold');
    },
  );

  test(
    'a hold that created its run’s reaper is ready while the engine has not answered the release of its creator lease',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await removeRun(run);
      });
      await using stack = new AsyncDisposableStack();
      const proxy = stack.use(await EngineProxy.start(engine));
      const client = stack.use(
        await Docker.connect({
          clock: globalThis,
          environment: { DOCKER_HOST: proxy.host },
        }),
      );
      // The first removal of a hold that creates the reaper is the release of its creator lease.
      const removal = proxy.hold('DELETE', /^\/containers\/[^/]+$/, 1);
      stack.defer(() => removal.release());

      const taking = ReaperHold.take(
        client,
        client.host,
        run,
        quick,
        globalThis,
      );

      await within(taking, t.signal, 'the hold');
      await within(
        removal.reached,
        t.signal,
        'the release of the creator lease',
      );
    },
  );

  test(
    'a release of the creator lease that fails ends the hold with an error that names the release, once the client’s disposal ended the hold',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await removeRun(run);
      });
      await using stack = new AsyncDisposableStack();
      const proxy = stack.use(await EngineProxy.start(engine));
      const client = await Docker.connect({
        clock: globalThis,
        environment: { DOCKER_HOST: proxy.host },
      });
      stack.use(client);
      let removals = 0;
      proxy.intercept('DELETE', /^\/containers\/[^/]+$/, () => {
        removals += 1;
        if (removals === 1)
          throw new Error('the test refuses the removal of the creator lease');
      });
      const hold = await within(
        ReaperHold.take(client, client.host, run, quick, globalThis),
        t.signal,
        'the hold',
      );
      await waitFor(() => assert.equal(removals, 1), {
        signal: t.signal,
        interval: 20,
      });
      // The proxy wrote its refusal before this request reached it, so the
      // client read the refusal first: a disposal before that read would stop
      // the release, which is no failure.
      await client.info();

      await client[Symbol.asyncDispose]();

      await assert.rejects(
        within(hold.ended(), t.signal, 'the end of the hold'),
        {
          message: new RegExp(
            `^The release of the creator lease of the reaper ${reaperName(run)} failed: .*the test refuses the removal of the creator lease`,
          ),
        },
      );
    },
  );

  test(
    'a reaper whose creator lease ends after the reaper looked at it ends its wait for a first hold at that end',
    { skip: proxyless },
    async (t) => {
      const run = randomUUID();
      await present('alpine:latest');
      await using stack = new AsyncDisposableStack();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(() => removeRun(run));
      const owned = await object(run);
      // The test is the creator: its lease has the run's label, so removeRun
      // removes it when the test fails before it ends it.
      const lease = await new DockerLeases({
        docker,
        image: LEASE_IMAGE,
        labels: { [RUN_LABEL]: run, [LEASE_KIND_LABEL]: 'creator' },
      }).hold();
      const proxy = stack.use(await EngineProxy.start(engine));
      const { id } = await proxiedReaper(stack, proxy, run, quick, lease.id);
      // The reaper's one look at its creator lease reached the engine, and its
      // `docker inspect` exited: the look has its answer, that the lease runs.
      await waitFor(
        async () => {
          assert.ok(
            proxy.requests.some(
              ({ method, path }) =>
                method === 'GET' && path === `/containers/${lease.id}/json`,
            ),
            'the reaper looked at its creator lease',
          );
          const reaper = await docker.containers.find(id);
          assert.ok(reaper);
          const { stdout } = await reaper.exec({
            Cmd: ['pgrep', '-f', 'docker inspect'],
          });
          assert.equal(stdout.trim(), '', 'the look has its answer');
        },
        { signal: t.signal, interval: 100 },
      );

      await lease[Symbol.asyncDispose]();

      await reaperRemoved(t, run, async () =>
        assert.equal(await exists(owned), false),
      );
    },
  );
});

// Each test starts a privileged docker:dind engine of its own; two at a time bound the load on the engine host.
group('the reaper on a second engine of its own', () => {
  test('a hold whose /var/run/docker.sock reaches another engine removes that reaper, holds one on the socket of its client, and that reaper removes the run’s objects on its engine once the holder is killed', async (t) => {
    const relay = shortSocket();
    // Its /var/run/docker.sock is the socket of the engine of this process.
    await using second = await secondEngine({
      sockets: [relay],
      binds: ['/var/run/docker.sock:/var/run/docker.sock'],
      relay,
    });
    const launched = await launcher({ DOCKER_HOST: second.host });
    const { run } = launched;
    using removed = await removedReapers(second, run);
    try {
      launched.go();
      await launched.line();
      const held = await reaperSockets(second.client, run);
      launched.send('create');
      const id = await launched.line();

      await killed(launched.child);

      assert.deepEqual(held, [relay]);
      await reaperRemoved(
        t,
        run,
        async () => {
          assert.deepEqual(removed.sockets, ['/var/run/docker.sock', relay]);
          assert.equal(await second.client.containers.find(id), undefined);
        },
        second.client,
      );
    } finally {
      await killed(launched.child);
    }
  });

  test('defaults() rejects with each socket that it tried and why, when no socket reaches the engine, and leaves no reaper and no directory at the missing path', async () => {
    const relay = shortSocket();
    // It has no file at the path of the relay, and its /var/run/docker.sock is
    // the socket of the engine of this process.
    await using second = await secondEngine({
      sockets: [shortSocket()],
      binds: ['/var/run/docker.sock:/var/run/docker.sock'],
      relay,
    });
    // The run of this process.
    const run = runId;
    const testbed = new DockerTestbed({
      environment: { DOCKER_HOST: second.host },
    });
    await assert.rejects(testbed.defaults(), {
      message: `The reaper ${reaperName(run)} found no socket of the engine ${second.host} that reaches that engine: /var/run/docker.sock: the socket reaches an engine that does not run this reaper; ${relay}: the engine’s host has no file at this path`,
    });

    assert.deepEqual(await reaperSockets(second.client, run), []);
    const { exitCode } = await second.container.exec({
      Cmd: ['test', '-e', relay],
    });
    assert.equal(exitCode, 1);
  });

  test('a hold whose /var/run/docker.sock and client socket both reach the engine keeps /var/run/docker.sock', async () => {
    const relay = shortSocket();
    await using second = await secondEngine({
      sockets: ['/var/run/docker.sock', relay],
      relay,
    });
    const launched = await launcher({ DOCKER_HOST: second.host });
    const { run } = launched;
    try {
      launched.go();
      await launched.line();

      assert.deepEqual(await reaperSockets(second.client, run), [
        '/var/run/docker.sock',
      ]);
    } finally {
      await killed(launched.child);
    }
  });

  test('defaults() names /var/run/docker.sock as a socket that does not answer, when the engine’s host has a file there that no engine listens on', async () => {
    const relay = shortSocket();
    // It has no file at the path of the relay, and its dockerd listens on
    // another path only.
    await using second = await secondEngine({
      sockets: [shortSocket()],
      relay,
    });
    // Platform setup that no operation of the testbed exposes: a regular file at
    // /var/run/docker.sock of the engine's host.
    const made = await second.container.exec({
      Cmd: ['sh', '-c', ': > /var/run/docker.sock'],
    });
    assert.equal(made.exitCode, 0);
    // The run of this process.
    const run = runId;
    const testbed = new DockerTestbed({
      environment: { DOCKER_HOST: second.host },
    });
    await assert.rejects(testbed.defaults(), {
      message: `The reaper ${reaperName(run)} found no socket of the engine ${second.host} that reaches that engine: /var/run/docker.sock: the socket does not answer: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?; ${relay}: the engine’s host has no file at this path`,
    });

    assert.deepEqual(await reaperSockets(second.client, run), []);
  });

  test('a test process whose reaper on the socket of its client was removed holds a new reaper on that socket first, before /var/run/docker.sock, which reaches another engine', async (t) => {
    const relay = shortSocket();
    // Its /var/run/docker.sock is the socket of the engine of this process.
    await using second = await secondEngine({
      sockets: [relay],
      binds: ['/var/run/docker.sock:/var/run/docker.sock'],
      relay,
    });
    const launched = await launcher({ DOCKER_HOST: second.host });
    const { run } = launched;
    using removed = await removedReapers(second, run);
    try {
      launched.go();
      await launched.line();
      const [first] = await second.client.containers.list({
        filters: { label: [`${REAPER_LABEL}=${run}`] },
      });
      assert.ok(first);

      // The engine ends the hold, as at a removal of the reaper by another tool.
      await (
        await second.client.containers.find(first.Id)
      )?.remove({
        force: true,
      });
      await gone(t, async () => {
        const [next] = await second.client.containers.list({
          filters: { label: [`${REAPER_LABEL}=${run}`] },
        });
        assert.ok(next !== undefined && next.Id !== first.Id, 'a new reaper');
        assert.deepEqual(await reaperSockets(second.client, run), [relay]);
      });
      await killed(launched.child);

      // A kill before the new hold attached leaves the reaper waiting for a
      // first holder: 60 s by default.
      await reaperRemoved(
        t,
        run,
        async () =>
          assert.deepEqual(removed.sockets, [
            '/var/run/docker.sock',
            relay,
            relay,
          ]),
        second.client,
      );
    } finally {
      await killed(launched.child);
    }
  });

  test('a holder holds the reaper of its run again after a restart of the engine, and that reaper keeps the run’s objects', async (t) => {
    const relay = shortSocket();
    await using second = await secondEngine({
      sockets: ['/var/run/docker.sock'],
      relay,
    });
    const run = randomUUID();
    const child = await holder(run, quick, {
      ...process.env,
      DOCKER_HOST: second.host,
    });
    try {
      const owned = await objectOn(second.client, run);

      await second.restart(t.signal);

      await waitFor(
        async () => assert.equal(await heldOn(second.client, run), 1),
        { signal: t.signal, interval: 100 },
      );
      assert.notEqual(await second.client.containers.find(owned), undefined);
    } finally {
      await killed(child);
    }
  });

  test('a reaper that the engine starts again after its restart waits for a first holder, so a holder that comes back late finds the run’s objects', async (t) => {
    const relay = shortSocket();
    await using second = await secondEngine({
      sockets: ['/var/run/docker.sock'],
      relay,
    });
    const run = randomUUID();
    const child = await holder(run, quick, {
      ...process.env,
      DOCKER_HOST: second.host,
    });
    try {
      const owned = await objectOn(second.client, run);

      // A test process that is slow to come back, as one whose event loop is busy.
      child.signal('SIGSTOP');
      try {
        await second.restart(t.signal);
        // A fixed window, longer than the grace and the passes of the reaper:
        // a reaper that did not wait for a first holder removed the run's
        // objects within it.
        await delay(quick.grace + quick.interval * quick.passes + 2_000);
      } finally {
        child.signal('SIGCONT');
      }

      await waitFor(
        async () => assert.equal(await heldOn(second.client, run), 1),
        { signal: t.signal, interval: 100 },
      );
      assert.notEqual(await second.client.containers.find(owned), undefined);
    } finally {
      await killed(child);
    }
  });
});

// Each test below waits on a short window of real time, so they run alone, one after another, before the groups.

test('a container that the engine creates after the first pass of the reaper is removed by a re-check pass', async (t) => {
  const run = randomUUID();
  await present('alpine:latest');
  // The re-check passes span 6 s after the first pass.
  const settings = { ...quick, grace: 300, interval: 3_000, passes: 2 };
  const ids: string[] = [];
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => removeRun(run, ids));

  const child = await holder(run, settings);
  cleanup.defer(() => killed(child));
  const [reaper] = await reapers(run);
  assert.ok(reaper);
  ids.push(await object(run));
  const removed = (await docker.containers.find(ids[0]!))!
    .wait({ condition: 'removed', signal: t.signal })
    .catch((error: unknown) => {
      if (!(error instanceof ContainerNotFoundError)) throw error;
    });
  await killed(child);
  // The first pass removes the first container, after its list.
  await within(removed, t.signal, 'the removal by the first pass');

  // No anonymous volume: one would hold up the volume removal of the first pass.
  const late = await docker.containers.create({
    Image: 'alpine:latest',
    Cmd: ['sleep', '3600'],
    Labels: { [RUN_LABEL]: run },
  });
  ids.push(late.id);
  // A re-check pass can remove the late container between its create and its
  // start, which the engine then refuses with No such container (#7267): that
  // removal is the fact under test too.
  await late.start().catch((error: unknown) => {
    if (!(error instanceof ContainerNotFoundError)) throw error;
  });

  // The fact under test: a re-check pass removed the late container.
  await gone(t, async () => assert.equal(await exists(ids[1]!), false));
  // The reaper ended: removed, or kept after a call hit its request time
  // limit. A failure names what the reaper wrote.
  await gone(t, async () => {
    if (await reaperEnded(reaper, run)) return;
    const logs = await (await docker.containers.find(reaper))?.logs();
    assert.fail(`the reaper has not ended:\n${logs?.stderr ?? ''}`);
  });
});

test('a reaper whose engine restarts after its last holder was killed starts again by itself, and removes the run’s objects and itself with no test process', async (t) => {
  const relay = shortSocket();
  await using second = await secondEngine({
    sockets: ['/var/run/docker.sock'],
    relay,
  });
  const run = randomUUID();
  // The grace is longer than the stop of the engine, which ends the reaper
  // within Docker's stop timeout of 10 s: the engine restarts while the reaper
  // waits its grace.
  const settings = { ...quick, grace: 20_000, firstHolder: 1_000 };
  const child = await holder(run, settings, {
    ...process.env,
    DOCKER_HOST: second.host,
  });
  try {
    const owned = await objectOn(second.client, run);
    await killed(child);

    await second.restart(t.signal);
    const keptUntilTheRestart =
      (await second.client.containers.find(owned)) !== undefined;

    assert.equal(keptUntilTheRestart, true);
    await reaperRemoved(
      t,
      run,
      async () =>
        assert.equal(await second.client.containers.find(owned), undefined),
      second.client,
    );
  } finally {
    await killed(child);
  }
});

test('a holder holds the reaper of its run again after a kill of the reaper’s process, and that reaper keeps the run’s objects', async (t) => {
  const relay = shortSocket();
  await using second = await secondEngine({
    sockets: ['/var/run/docker.sock'],
    relay,
  });
  const run = randomUUID();
  // A short wait for a first holder: a reaper that its holder does not hold
  // again within it removes the run's objects.
  const settings = { ...quick, firstHolder: 2_000 };
  const child = await holder(run, settings, {
    ...process.env,
    DOCKER_HOST: second.host,
  });
  try {
    const owned = await objectOn(second.client, run);
    const [reaper] = await second.client.containers.list({
      filters: { label: [`${REAPER_LABEL}=${run}`] },
    });
    assert.ok(reaper);
    const pid = (
      await (await second.client.containers.find(reaper.Id))?.inspect()
    )?.State?.Pid;
    assert.ok(pid !== undefined);

    // A SIGKILL on the engine's host, as at a kill for lack of memory: not a
    // stop through the engine, after which Docker does not start it again.
    const kill = await second.container.exec({
      Cmd: ['kill', '-9', String(pid)],
    });

    assert.equal(kill.exitCode, 0);
    await waitFor(
      async () => assert.equal(await heldOn(second.client, run), 1),
      { signal: t.signal, interval: 100 },
    );
    assert.notEqual(await second.client.containers.find(owned), undefined);
  } finally {
    await killed(child);
  }
});

/** The OpenSSH server of `droppableSshEngine`: a key login as root, with the defaults of sshd for a client that went away. Alpine's sshd_config sets `AllowTcpForwarding no`, which also denies the connect to the engine socket. */
const sshdScript = [
  'apk add --no-cache openssh-server iptables > /dev/null',
  'ssh-keygen -A > /dev/null',
  'mkdir -p /root/.ssh',
  'printf "%s\\n" "$KEY" > /root/.ssh/authorized_keys',
  'exec /usr/sbin/sshd -D -e -o ClientAliveInterval=0 -o TCPKeepAlive=yes -o AllowTcpForwarding=yes -o AllowStreamLocalForwarding=yes -o PermitRootLogin=prohibit-password',
].join(' && ');

/** The exit status of `dropWhenQuiet` while sshd has a byte that its client did not acknowledge. */
const unacknowledged = 3;

/**
 * Drops each packet of port 22 in the network namespace of sshd, both ways,
 * once each established connection of port 22 has no byte that sshd sent and
 * its client did not acknowledge, and exits `unacknowledged` before that
 * (#5612). Such a byte gets retransmitted after the drop, so `tcp_retries2`
 * ends the connection with no keep-alive byte. In /proc/net/tcp and
 * /proc/net/tcp6, column 4 is the state (`01` is ESTABLISHED) and column 5 is
 * `tx_queue:rx_queue` in hex; for an established socket, tx_queue is
 * `write_seq - snd_una`: the bytes that sshd wrote and its client did not
 * acknowledge yet. The check needs one established connection at least, so a
 * table that it cannot read never passes it.
 */
const dropWhenQuiet = [
  `awk '$4 == "01" && $2 ~ /:0016$/ { seen = 1; if ($5 !~ /^0+:/) sent = 1 } END { exit seen && !sent ? 0 : ${unacknowledged} }' /proc/net/tcp /proc/net/tcp6`,
  'iptables -I INPUT -p tcp --dport 22 -j DROP',
  'iptables -I OUTPUT -p tcp --sport 22 -j DROP',
].join(' && ');

/** The first bytes that the server at `host`:`port` sends, or nothing when it closes first. */
async function banner({
  host,
  port,
}: {
  host: string;
  port: number;
}): Promise<string> {
  const socket = connect(port, host);
  try {
    const [data] = await Promise.race([
      once(socket, 'data'),
      once(socket, 'close').then(() => ['']),
    ]);
    return String(data);
  } finally {
    socket.destroy();
  }
}

/**
 * An SSH engine host whose network a test can cut (#5543): an OpenSSH server
 * in a container of the local engine, which reaches that engine at
 * /var/run/docker.sock. sshd sends no probe of its own (`ClientAliveInterval
 * 0`, its default), and TCP keep-alive waits 2 h. `tcp_retries2=5` in the
 * network namespace of the container ends a connection whose data gets no
 * answer after about 12.6 s, instead of about 15.4 min. Platform setup that
 * no product operation exposes: a holder machine that goes away with no
 * close.
 */
async function droppableSshEngine() {
  await using stack = new AsyncDisposableStack();
  const directory = stack.use(
    await new TemporaryFiles().directory('zukhruf-sshd-'),
  );
  const key = join(directory.path, 'id_ed25519');
  const keygen = await new Command(
    'ssh-keygen',
    ['-q', '-t', 'ed25519', '-N', '', '-f', key],
    { env: process.env, clock: globalThis },
  ).run();
  if (keygen.exitCode !== 0) throw new ExitError('ssh-keygen', keygen);
  const service = stack.use(
    await new DockerTestbed({ environment: process.env }).serve(
      {
        Image: 'alpine:latest',
        Entrypoint: ['sh', '-c', sshdScript],
        Env: [`KEY=${(await readFile(`${key}.pub`, 'utf8')).trim()}`],
        HostConfig: {
          CapAdd: ['NET_ADMIN'],
          Sysctls: { 'net.ipv4.tcp_retries2': '5' },
          Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
        },
      },
      {
        internalPort: 22,
        wait: {
          until: (service, exited) =>
            waitFor(
              async () => assert.match(await banner(service), /^SSH-2\.0-/),
              {
                signal: exited,
                interval: 200,
              },
            ),
          timeout: 60_000,
        },
      },
    ),
  );
  const hostKey = await service.container.exec({
    Cmd: ['cat', '/etc/ssh/ssh_host_ed25519_key.pub'],
  });
  const knownHosts = join(directory.path, 'known_hosts');
  await writeFile(
    knownHosts,
    `[${service.host}]:${service.port} ${hostKey.stdout.trim()}\n`,
  );
  const owned = stack.move();
  return {
    /** The ssh:// host of the local engine through the server. */
    host: `ssh://root@${service.host}:${service.port}/var/run/docker.sock`,
    /** The flags of `ssh` that log in with the test's key and trust only the server's host key. */
    flags: [
      '-F',
      '/dev/null',
      '-i',
      key,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      `UserKnownHostsFile=${knownHosts}`,
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      'StrictHostKeyChecking=yes',
    ],
    /** Drops each packet of port 22 in the server's network namespace, both ways, once the client acknowledged each byte of sshd: no close, no answer and no retransmission reaches either side. */
    async drop(signal: AbortSignal) {
      const dropped = await waitFor(
        async () => {
          const tried = await service.container.exec(
            { Cmd: ['sh', '-c', dropWhenQuiet] },
            { signal },
          );
          assert.notEqual(
            tried.exitCode,
            unacknowledged,
            'sshd has a byte on port 22 that its client did not acknowledge',
          );
          return tried;
        },
        { signal },
      );
      assert.equal(dropped.exitCode, 0, dropped.stderr);
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/**
 * A process that holds the reaper of `run` with `settings` through its own
 * SSH connection to `host`, prints `held`, and lives until it is killed. At
 * the line `block`, it blocks its event loop for 20 s, as a busy test process
 * can, and prints `unblocked` from a timer of 0 ms, so each timer that the
 * block held back has run first. 20 s is longer than the 15 s between two
 * keep-alive bytes of the hold (root ADR 0012), so at least one byte comes
 * while the loop cannot read it.
 */
function sshHolder(
  run: string,
  settings: ReaperSettings,
  { host, flags }: { host: string; flags: string[] },
): Promise<Program> {
  return program(
    `
      import { createInterface } from 'node:readline';
      const docker = await Docker.connect({ clock: globalThis, environment: process.env, sshFlags: ${JSON.stringify(flags)} });
      await ReaperHold.take(docker, docker.host, ${JSON.stringify(run)}, ${JSON.stringify(settings)}, globalThis);
      console.log('held');
      for await (const command of createInterface({ input: process.stdin })) {
        if (command !== 'block') continue;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
        setTimeout(() => console.log('unblocked'), 0);
      }
    `,
    { ...process.env, DOCKER_HOST: host },
  );
}

group('the reaper over SSH', () => {
  // The wait ends at the time limit of the test target, 300 s, with the start
  // of the SSH server and the hold. With a keep-alive byte each 15 s, about 12.6 s of
  // retransmissions, the grace and the passes, it ends in about 35 s; with no
  // keep-alive byte, TCP keep-alive of the engine's host waits 2 h.
  test('a holder whose network goes away with no close, and then the holder, ends its hold within the keep-alive interval and the retransmission limit of the engine’s host, and the reaper removes the run’s objects', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    await using sshd = await droppableSshEngine();
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run));
    const held = await sshHolder(run, quick, sshd);
    cleanup.defer(() => killed(held.child));
    assert.equal(await held.line(), 'held');
    const id = await object(run);

    await sshd.drop(t.signal);
    await killed(held.child);

    await reaperRemoved(t, run, async () =>
      assert.equal(await exists(id), false),
    );
  });

  test('a holder that is killed with its network up ends its hold, and the reaper removes the run’s objects', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    await using sshd = await droppableSshEngine();
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run));
    const held = await sshHolder(run, quick, sshd);
    cleanup.defer(() => killed(held.child));
    assert.equal(await held.line(), 'held');
    const id = await object(run);

    await killed(held.child);

    await reaperRemoved(t, run, async () =>
      assert.equal(await exists(id), false),
    );
  });

  test('a holder whose event loop is blocked for 20 s, past a keep-alive byte, keeps its hold, and the reaper removes nothing', async () => {
    const run = randomUUID();
    await present('alpine:latest');
    await using sshd = await droppableSshEngine();
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run));
    const held = await sshHolder(run, quick, sshd);
    cleanup.defer(() => killed(held.child));
    assert.equal(await held.line(), 'held');
    const id = await object(run);
    const reaper = await reapers(run);

    held.send('block');
    assert.equal(await held.line(), 'unblocked');
    // A fixed window, longer than the grace and the passes of the reaper: a
    // hold that a timer ended after the block is gone, and its reaper acted.
    await delay(quick.grace + quick.passes * quick.interval + 1_000);

    assert.equal(await heldOn(docker, run), 1);
    assert.equal(await exists(id), true);
    assert.deepEqual(await reapers(run), reaper);
    assert.equal(reaper.length, 1);
  });
  test('a holder whose shared SSH connection ends while it lives, because the process that hosts the control master ends, holds the reaper again over a connection of its own', async (t) => {
    const run = randomUUID();
    await present('alpine:latest');
    await using sshd = await droppableSshEngine();
    await using sockets = await new TemporaryFiles().directory('zukhruf-cm-');
    const shared = {
      host: sshd.host,
      flags: [
        ...sshd.flags,
        '-o',
        'ControlMaster=auto',
        '-o',
        `ControlPath=${join(sockets.path, 'cm')}`,
      ],
    };
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run));
    const master = await program(
      `
        const docker = await Docker.connect({ clock: globalThis, environment: process.env, sshFlags: ${JSON.stringify(shared.flags)} });
        await docker.info();
        console.log('master');
        setInterval(() => {}, 60_000);
      `,
      { ...process.env, DOCKER_HOST: shared.host },
    );
    cleanup.defer(() => killed(master.child));
    assert.equal(await master.line(), 'master');
    const held = await sshHolder(run, quick, shared);
    cleanup.defer(() => killed(held.child));
    assert.equal(await held.line(), 'held');
    const holds = async () => {
      const found: string[] = [];
      for (const reaper of await reapers(run))
        for (const pid of await holdersOf(reaper))
          found.push(`${reaper} ${pid}`);
      return found;
    };
    const before = await holds();

    await killed(master.child);

    const ended = held.child.ended.then((end) => {
      throw new Error(`The holder ended: ${JSON.stringify(end)}`);
    });
    await Promise.race([
      ended,
      gone(t, async () => {
        const after = await holds();
        assert.equal(after.length, 1);
        assert.ok(!before.includes(after[0]!));
      }),
    ]);
    assert.equal(before.length, 1);
  });
});

/**
 * A process that takes the lease `name` of DockerLeases, with the run label of `run`,
 * through its own SSH connection to `host`, as the `DockerTestbed` of each
 * test process does (ADR 0050), prints `held`, and lives until it is killed.
 * No reaper holds `run`, so only the end of the lease's attach ends the lease.
 */
function sshLeaseHolder(
  run: string,
  name: string,
  { host, flags }: { host: string; flags: string[] },
): Promise<Program> {
  return program(
    `
      import { DockerLeases } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker-lease'))};
      const docker = await Docker.connect({ clock: globalThis, environment: process.env, sshFlags: ${JSON.stringify(flags)} });
      const leases = new DockerLeases({ docker, image: ${JSON.stringify(LEASE_IMAGE)}, labels: { ${JSON.stringify(RUN_LABEL)}: ${JSON.stringify(run)} } });
      const lease = await leases.tryAcquire(${JSON.stringify(name)});
      if (lease === undefined) throw new Error('Another holder has the lease');
      console.log('held');
      setInterval(() => {}, 60_000);
    `,
    { ...process.env, DOCKER_HOST: host },
  );
}

group('a Docker lease over SSH', () => {
  // The wait ends at the time limit of the test target, 300 s, with the start
  // of the SSH server and the lease. With a keep-alive byte each 15 s and about
  // 12.6 s of retransmissions, it ends in about 30 s; with no keep-alive byte,
  // TCP keep-alive of the engine's host waits 2 h.
  test('a Docker lease whose holder reaches the engine over SSH, and whose network and then holder go away with no close, ends within the keep-alive interval and the retransmission limit of the engine’s host', async (t) => {
    const run = randomUUID();
    const name = `zukhruf-testing-lease-${run}`;
    await present(LEASE_IMAGE);
    await using sshd = await droppableSshEngine();
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => removeRun(run));
    const held = await sshLeaseHolder(run, name, sshd);
    cleanup.defer(() => killed(held.child));
    assert.equal(await held.line(), 'held');

    await sshd.drop(t.signal);
    await killed(held.child);

    await gone(t, async () => assert.equal(await exists(name), false));
  });
});

/** What a test process made, as it printed it. */
interface Made {
  run: string;
  dedicated: string;
  server: string;
  database: string;
  user: string;
  volume: string;
  directory: string;
}

group('a test process is a run of its own', () => {
  void test.each(
    [
      'is killed',
      'disposes them and ends',
      'ends without their disposal',
    ] as const,
    (end) =>
      test(`a test process that made a dedicated server, a database of a shared server, a volume and a host directory, and then ${end}, leaves none of them and no reaper on the engine`, async (t) => {
        const scope = { [SCOPE_LABEL]: randomUUID() };
        await present('alpine:latest');
        const maker = await program(
          `
          import { createInterface } from 'node:readline';
          const { Postgres } = await import(${JSON.stringify(new URL('../databases/postgres.ts', import.meta.url).href)});
          const made = new AsyncDisposableStack();
          const postgres = new Postgres({ environment: process.env, labels: ${JSON.stringify(scope)} });
          const dedicated = made.use(await postgres.start());
          const shared = made.use(await postgres.database());
          const testbed = new DockerTestbed({ environment: process.env });
          const volume = made.use(await testbed.volume());
          const directory = made.use(await testbed.directory());
          await directory.writeFile('file.txt', 'owned');
          const { Labels } = await testbed.defaults();
          console.log(JSON.stringify({ run: Labels[${JSON.stringify(RUN_LABEL)}], dedicated: dedicated.containerId, server: shared.containerId, database: shared.database, user: shared.user, volume: volume.name, directory: directory.path }));
          for await (const line of createInterface({ input: process.stdin }));
          ${end === 'disposes them and ends' ? 'await made.disposeAsync();' : ''}
        `,
          childEnvironment(),
        );
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(() => killed(maker.child));

        const made: Made = JSON.parse(await maker.line());
        cleanup.defer(async () => {
          await removeRun(made.run, [made.dedicated, made.server]);
          await (
            await docker.volumes.find(made.volume)
          )?.remove({ force: true });
        });
        const ofRun = { label: [`${RUN_LABEL}=${made.run}`] };
        const containersOfRun = (
          await docker.containers.list({ all: true, filters: ofRun })
        ).map(({ Id }) => Id);
        const volumesOfRun = (
          await docker.volumes.list({ filters: ofRun })
        ).map(({ Name }) => Name);
        const reapersWhileItLives = await reapers(made.run);
        const madeOnHost = await onEngineHost(made.directory);
        const recordsWhileItLives = await recordsOfDatabase(made.database);
        const databasesWhileItLives = await databasesOf(
          { containerId: made.server, user: made.user },
          made.run,
        );
        if (end === 'is killed') await killed(maker.child);
        else {
          maker.child.stdin.end();
          assert.equal((await maker.child.ended).exitCode, 0);
        }

        assert.ok(containersOfRun.includes(made.dedicated));
        assert.ok(volumesOfRun.includes(made.volume));
        assert.equal(reapersWhileItLives.length, 1);
        assert.equal(madeOnHost, true);
        assert.equal(recordsWhileItLives.length, 1);
        assert.deepEqual(databasesWhileItLives, [made.database]);
        await reaperRemoved(t, made.run, async () => {
          assert.equal(await exists(made.dedicated), false);
          assert.equal(await volumeExists(made.volume), false);
          assert.deepEqual(await recordsOfDatabase(made.database), []);
          assert.equal(await onEngineHost(made.directory), false);
        });
        assert.deepEqual(
          await databasesOf(
            { containerId: made.server, user: made.user },
            made.run,
          ),
          [],
        );
      }),
  );

  test('a test process holds the reaper of its run once for all its testbeds, and the reaper removes what a later testbed made once the process is killed', async (t) => {
    await present('alpine:latest');
    const maker = await program(
      `
        const first = new DockerTestbed({ environment: process.env });
        await first.volume();
        const second = new DockerTestbed({ environment: process.env });
        const container = await second.start({ Image: 'alpine:latest', Cmd: ['sleep', '3600'] });
        const { Labels } = await second.defaults();
        console.log(JSON.stringify({ run: Labels[${JSON.stringify(RUN_LABEL)}], container: container.id }));
        setInterval(() => {}, 60_000);
      `,
      childEnvironment(),
    );
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => killed(maker.child));

    const made: { run: string; container: string } = JSON.parse(
      await maker.line(),
    );
    cleanup.defer(() => removeRun(made.run, [made.container]));
    const [reaper] = await reapers(made.run);
    const holdersWhileItLives =
      reaper === undefined ? [] : await holdersOf(reaper);
    await killed(maker.child);

    assert.equal(holdersWhileItLives.length, 1);
    await reaperRemoved(t, made.run, async () =>
      assert.equal(await exists(made.container), false),
    );
  });
});

describe('the groups', { concurrency: true }, () => {
  for (const register of groups) register();
});
