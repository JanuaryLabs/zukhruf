import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { connect, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { type TestContext, describe } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { untilAborted } from '@zukhruf/async';
import { BindSourceNotFoundError, Docker } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command, type CommandOptions, ExitError } from '@zukhruf/process';

import { waitFor } from '../async/wait-for.ts';
import {
  childEnvironment,
  library,
  runModule,
} from '../testing/child-process.ts';
import { engine, proxyless } from '../testing/current-engine.ts';
import { docker } from '../testing/engine-client.ts';
import { EngineProxy } from '../testing/engine-proxy.ts';
import { EngineLease } from './engine-lease.ts';
import { DockerTestbed } from './index.ts';
import {
  REAPER_DEFAULTS,
  REAPER_IMAGE,
  REAPER_LABEL,
  type ReaperSettings,
  reaperName,
  reaperRequest,
} from './reaper.ts';
import { directoryParent } from './run-records.ts';

const signals =
  process.platform === 'win32'
    ? 'On Windows, process.kill() ends a process at once for each signal (Node, Signal events)'
    : false;
const client = JSON.stringify(import.meta.resolve('@zukhruf/docker'));

/** What a worker of a run created, written where the test can read it. */
interface State {
  id: string;
  general: string;
  path: string;
  volume: string;
  /** Of the server, which runs with --rm. */
  anonymousVolumes: string[];
  /** Of the general container, which does not. */
  generalVolumes: string[];
  run: string;
  /** Of the test process. */
  pid: number;
}

/**
 * A test file of a run that creates one of everything a run owns, records
 * it in `statePath`, and then ends the way `ending` says.
 */
const workerSource = (statePath: string, ending: string, timeout: number) => `
  import { test } from 'node:test';
  import { existsSync } from 'node:fs';
  import { writeFile } from 'node:fs/promises';
  import { setTimeout } from 'node:timers/promises';
  import { DockerTestbed } from ${library};
  import { runId } from ${runModule};
  test('disposable resources before interruption', { timeout: ${timeout} }, async (t) => {
    const docker = new DockerTestbed({ environment: process.env });
    const { container } = await docker.serve({ Image: 'postgres:18-alpine', Env: ['POSTGRES_PASSWORD=test'] }, { internalPort: 5432 });
    const general = await docker.start({ Image: 'postgres:18-alpine', Cmd: ['sleep', '600'] });
    const fixture = await docker.directory();
    await fixture.writeFile('sentinel.txt', 'owned');
    const volume = await docker.volume();
    const anonymous = async (handle) => (await handle.inspect()).Mounts.filter(mount => mount.Type === 'volume').map(mount => mount.Name);
    const anonymousVolumes = await anonymous(container);
    const generalVolumes = await anonymous(general);
    await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ id: container.id, general: general.id, path: fixture.path, volume: volume.name, anonymousVolumes, generalVolumes, run: runId, pid: process.pid }));
    ${ending}
  });
`;

/** What a small worker of a run created. */
interface SmallState {
  id: string;
  run: string;
  /** Of the test process. */
  pid: number;
}

/** A test file of a run that starts one container, records it, then runs `ending`. */
const smallWorkerSource = (statePath: string, ending: string) => `
  import { test } from 'node:test';
  import { writeFile } from 'node:fs/promises';
  import { setTimeout } from 'node:timers/promises';
  import { DockerTestbed } from ${library};
  import { runId } from ${runModule};
  test('one container', { timeout: 150000 }, async () => {
    const docker = new DockerTestbed({ environment: process.env });
    const container = await docker.start({ Image: 'alpine:latest', Cmd: ['sleep', '600'] });
    await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ id: container.id, run: runId, pid: process.pid }));
    ${ending}
  });
`;

/** The environment of a runner whose engine is `proxy`. */
const proxiedEnvironment = (
  proxy: EngineProxy,
): Record<string, string | undefined> => ({
  ...childEnvironment(),
  // A selected context wins over DOCKER_HOST.
  DOCKER_CONTEXT: undefined,
  DOCKER_HOST: proxy.host,
});

/**
 * Runs Node.js with `args` and `options` until it ends or the test's limit,
 * and throws for an end other than exit code 0.
 */
async function passed(
  t: TestContext,
  args: string[],
  options: Pick<CommandOptions, 'env' | 'cwd'>,
): Promise<void> {
  const run = await new Command(process.execPath, args, {
    ...options,
    name: 'node',
    clock: globalThis,
  }).run({ signal: t.signal });
  if (run.exitCode !== 0) throw new ExitError('node', run);
}

/** Pulls `image` when the engine does not have it, for a create that does not pull. */
async function present(image: string): Promise<void> {
  if ((await docker.images.inspect(image)) === undefined)
    await docker.images.pull(image);
}

const exists = async (id: string): Promise<boolean> =>
  (await docker.containers.find(id)) !== undefined;

/**
 * True when the reaper `id` of `run` ended: it is gone, or it is a kept
 * reaper (ADR 0031), which exited with 0 under the name
 * `<reaperName(run)>-<self>` after a call hit its request time limit, as
 * endedOnce reads it.
 */
const reaperEnded = async (id: string, run: string): Promise<boolean> => {
  const reaper = await (await docker.containers.find(id))?.inspect();
  return (
    reaper === undefined ||
    (reaper.State?.Status === 'exited' &&
      reaper.State.ExitCode === 0 &&
      reaper.Name?.startsWith(`/${reaperName(run)}-`) === true)
  );
};

const volumeExists = async (name: string): Promise<boolean> =>
  (await docker.volumes.find(name)) !== undefined;

const running = async (id: string): Promise<boolean | undefined> =>
  (await (await docker.containers.find(id))?.inspect())?.State?.Running;

/** The containers that carry `label`, as `key=value`. */
const labelled = async (label: string): Promise<string[]> =>
  (
    await docker.containers.list({ all: true, filters: { label: [label] } })
  ).map(({ Id }) => Id);

/**
 * Resolves when `check` passes: the reaper of a run acts about 2 s after the
 * last test process of the run ended (ADR 0020).
 */
const reaped = (t: TestContext, check: () => Promise<void>): Promise<void> =>
  waitFor(check, { signal: t.signal, interval: 100 });

const removeContainer = async (id: string): Promise<void> =>
  (await docker.containers.find(id))?.remove({ force: true, v: true });

const removeVolume = async (name: string): Promise<void> =>
  (await docker.volumes.find(name))?.remove({ force: true });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readState<T>(t: TestContext, statePath: string): Promise<T> {
  return waitFor(async () => JSON.parse(await readFile(statePath, 'utf8')), {
    signal: t.signal,
    interval: 250,
  });
}

async function removeLeftovers(state: State | undefined): Promise<void> {
  if (!state) return;
  for (const id of [state.id, state.general]) await removeContainer(id);
  for (const name of [
    state.volume,
    ...state.anonymousVolumes,
    ...state.generalVolumes,
  ])
    await removeVolume(name);
}

/**
 * A started Node.js process whose stdout is read to its end as it comes.
 * `output()` gives the lines of stdout so far, and then the stderr tail.
 */
async function started(
  args: string[],
  env: Record<string, string | undefined>,
) {
  const child = await new Command(process.execPath, args, {
    env,
    clock: globalThis,
  }).start({ stdin: 'ignore' });
  const stdout: string[] = [];
  void (async () => {
    for await (const line of child.lines()) stdout.push(line);
  })();
  return {
    child,
    output: () => `${stdout.join('\n')}\n${child.stderrTail()}`,
  };
}

/** A process that holds the reaper of `run`, as a test process of it does, until it is killed. */
async function reaperHolder(t: TestContext, run: string) {
  const holding = await started(
    [
      '--input-type=module',
      '--eval',
      `
        import { Docker } from ${client};
        import { REAPER_DEFAULTS, ReaperHold } from ${JSON.stringify(new URL('../docker/reaper.ts', import.meta.url).href)};
        const docker = await Docker.connect({ clock: globalThis, environment: process.env });
        await ReaperHold.take(docker, docker.host, ${JSON.stringify(run)}, REAPER_DEFAULTS, globalThis);
        console.log('held');
        setInterval(() => {}, 60_000);
      `,
    ],
    process.env,
  );
  await waitFor(() => assert.match(holding.output(), /^held$/m), {
    signal: t.signal,
    interval: 50,
  });
  return holding;
}

/** What a worker created that only labels tie to its run, and a shared server. */
interface LabelState {
  container: string;
  volume: string;
  shared: string;
}

/** The manifest of this package. */
const manifest: { version: string } = JSON.parse(
  await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
);

/**
 * Another version of this package: a copy of its source below `directory`,
 * whose package.json names `version`. The copy resolves its dependencies
 * from the node_modules of this package. Gives the URL of its docker area.
 */
async function anotherVersion(
  directory: string,
  version: string,
): Promise<string> {
  const root = join(directory, 'another-version');
  await cp(fileURLToPath(new URL('../', import.meta.url)), join(root, 'src'), {
    recursive: true,
  });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ ...manifest, version }),
  );
  const dependency = findPackageJSON('p-memoize', import.meta.url);
  assert.ok(dependency !== undefined);
  await symlink(dirname(dirname(dependency)), join(root, 'node_modules'));
  return pathToFileURL(join(root, 'src', 'docker', 'index.ts')).href;
}

/** Code that reuses one shared server from the docker area at `library`, and writes its id to `statePath`. */
const reuseSource = (library: string, statePath: string, probe: string) => `
  const { DockerTestbed } = await import(${JSON.stringify(library)});
  const { writeFile } = await import('node:fs/promises');
  const docker = new DockerTestbed({ environment: process.env });
  const server = await docker.reuse({ Image: 'alpine:latest', Cmd: ['sleep', '3600'], Labels: { 'dev.zukhruf.testing.probe': ${JSON.stringify(probe)} } }, { internalPort: 80 });
  await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ id: server.container.id }));
`;

/**
 * Code that reuses one shared server from the docker area at `library`,
 * writes its id to `statePath`, and then keeps running until its standard
 * input ends.
 */
const holdingSource = (library: string, statePath: string, probe: string) => `
  const { DockerTestbed } = await import(${JSON.stringify(library)});
  const { writeFile } = await import('node:fs/promises');
  const docker = new DockerTestbed({ environment: process.env });
  const server = await docker.reuse({ Image: 'alpine:latest', Cmd: ['sleep', '3600'], Labels: { 'dev.zukhruf.testing.probe': ${JSON.stringify(probe)} } }, { internalPort: 80 });
  await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ id: server.container.id }));
  for await (const _ of process.stdin);
`;

/** A process that reuses a shared server and keeps running until `end()`. */
async function holder(
  t: TestContext,
  directory: string,
  probe: string,
  env: Record<string, string | undefined>,
) {
  const statePath = join(directory, `holder-${randomUUID()}.json`);
  const file = join(directory, `holder-${randomUUID()}.ts`);
  await writeFile(file, holdingSource(JSON.parse(library), statePath, probe));
  const child = await new Command(process.execPath, [file], {
    name: 'holder',
    env,
    clock: globalThis,
  }).start({ stdout: 'inherit', stderr: 'inherit' });
  const { stdin } = child;
  const end = async () => {
    stdin.end();
    await child.ended;
  };
  try {
    const { id } = await readState<{ id: string }>(t, statePath);
    return { id, child, end };
  } catch (error) {
    child.signal('SIGKILL');
    throw error;
  }
}

/** The fingerprint of the shared server `id`: the value of its server label. */
async function fingerprintOf(id: string): Promise<string> {
  const labels = (await (await docker.containers.find(id))?.inspect())?.Config
    ?.Labels;
  const fingerprint = labels?.['dev.zukhruf.testing.server'];
  assert.ok(fingerprint !== undefined, `${id} is not a shared server`);
  return fingerprint;
}

/** The name of the sweep lease of `fingerprint`: the name every reaper and every test process of that server agree on. */
const sweepLease = (fingerprint: string): string =>
  `zukhruf-testing-sweep-${fingerprint}`;

/** The running process leases of the shared server of `fingerprint`. */
const processLeases = async (fingerprint: string): Promise<string[]> =>
  (
    await docker.containers.list({
      filters: {
        label: [
          'dev.zukhruf.testing.lease=process',
          `dev.zukhruf.testing.lease.server=${fingerprint}`,
        ],
      },
    })
  ).map(({ Id }) => Id);

/** Waits until the shared server of `fingerprint` has no process lease. */
async function unleased(t: TestContext, fingerprint: string): Promise<void> {
  await waitFor(
    async () => assert.deepEqual(await processLeases(fingerprint), []),
    { signal: t.signal, interval: 100 },
  );
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * The creator lease of a reaper that the test creates itself: no container
 * has this name, so the reaper's first look finds its creator gone, as for a
 * process killed before its hold (ADR 0033).
 */
const GONE_CREATOR = 'zukhruf-testing-creator-gone';

/**
 * The expiry pass of a reaper of a new run with a TTL of 1 ms, as the reaper
 * of a run that used Docker does at its end eight days later, one day after
 * the TTL of each shared server (ADR 0020, item 4). `settings` changes the
 * settings of that reaper. It may take the sweep lease of the servers of
 * `fingerprints` only, so it keeps every other shared server of the engine.
 * Resolves, once the reaper ended once (endedOnce), with the fingerprints of
 * `fingerprints` whose sweep lease it asked for: a server it kept without
 * asking was never swept.
 */
async function sweep(
  fingerprints: readonly string[],
  settings: Partial<ReaperSettings>,
): Promise<Set<string>> {
  await using stack = new AsyncDisposableStack();
  const proxy = stack.use(await EngineProxy.start(engine));
  const { finished } = await proxiedReaper(
    stack,
    proxy,
    fingerprints,
    settings,
  );
  await finished;
  const asked = new Set<string>();
  for (const { method, path, body } of proxy.requests) {
    if (method !== 'POST' || path !== '/containers/create') continue;
    const { Labels: labels }: { Labels: Record<string, string> } =
      JSON.parse(body);
    const ours = fingerprints.find(
      (fingerprint) =>
        fingerprint === labels['dev.zukhruf.testing.lease.server'],
    );
    if (labels['dev.zukhruf.testing.lease'] === 'sweep' && ours !== undefined)
      asked.add(ours);
  }
  return asked;
}

/**
 * A process of the docker area at `library` reuses a shared server and exits.
 * Gives the server's id. A process that does not exit fails the test at
 * the test's limit, and is killed.
 */
async function reusedAndExited(
  t: TestContext,
  directory: string,
  library: string,
  probe: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  const statePath = join(directory, `reused-${randomUUID()}.json`);
  const file = join(directory, `reused-${randomUUID()}.ts`);
  await writeFile(file, reuseSource(library, statePath, probe));
  // The process must reuse the server and exit.
  await passed(t, [file], { env });
  return (await readState<{ id: string }>(t, statePath)).id;
}

/*
 * Each test below reuses a server with its own probe label, thus its own
 * fingerprint. The reaper of a run removes only servers older than the TTL,
 * so only the sweeps of these tests, eight days ahead, remove a server that
 * a test created. The tests of one file run at the same time. A test keeps its
 * server under a live process lease (`holder`) until the sweep under test
 * holds the sweep lease of that server: while it holds it, no other sweep
 * of this tree removes the server.
 */

/** Ends `other`, a holder of the server of `fingerprint`, and waits until its process lease is gone. */
async function ended(
  t: TestContext,
  other: Awaited<ReturnType<typeof holder>>,
  fingerprint: string,
): Promise<void> {
  await other.end();
  await unleased(t, fingerprint);
}

/** Takes the sweep lease of `fingerprint` as a reaper does, from this test process. */
async function sweepLeaseOf(fingerprint: string): Promise<EngineLease> {
  const lease = await EngineLease.take(
    await Docker.connect({ clock: globalThis, environment: process.env }),
    {
      'dev.zukhruf.testing.lease': 'sweep',
      'dev.zukhruf.testing.lease.server': fingerprint,
    },
    { name: sweepLease(fingerprint) },
  );
  assert.ok(lease, 'the sweep lease is free');
  return lease;
}

/**
 * A reaper of a new run whose engine requests go through `proxy`, as
 * moby-ryuk's tests give its reaper a client that fails chosen calls. Its
 * `docker` CLI reads `DOCKER_HOST`, so the test points it at a TCP port of
 * this process that forwards to the proxy. Its expiry pass removes a shared
 * server older than 1 ms, or than the `serverTtl` of `settings`, only if it
 * is a server of `fingerprints`: the proxy refuses the sweep lease of each
 * other shared server, so the test keeps the servers of other runs on the
 * engine. Gives its end once (endedOnce).
 */
async function proxiedReaper(
  stack: AsyncDisposableStack,
  proxy: EngineProxy,
  fingerprints: readonly string[],
  settings: Partial<ReaperSettings>,
): Promise<{ finished: Promise<'removed' | 'kept'> }> {
  proxy.sweepOnly(fingerprints);
  // Docker Desktop resolves host.docker.internal to this machine for each
  // container. On a native Linux engine the reaper reaches this machine at
  // the gateway of the default bridge, through the host-gateway entry: the
  // relay listens there, never on every address, because an engine proxy
  // that the LAN reaches is root on the machine.
  await present('alpine:latest');
  const resolves = await docker.containers.run({
    Image: 'alpine:latest',
    Cmd: ['getent', 'hosts', 'host.docker.internal'],
    HostConfig: { AutoRemove: true },
  });
  const desktop = resolves.exitCode === 0;
  const bridge = desktop
    ? undefined
    : await (await docker.networks.find('bridge'))?.inspect();
  const gateway = bridge?.IPAM?.Config?.[0]?.Gateway;
  assert.ok(desktop || gateway !== undefined, 'the bridge has a gateway');
  const socket = proxy.host.slice('unix://'.length);
  const relay = createServer((client) => {
    const upstream = connect(socket);
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  relay.listen(0, gateway ?? '127.0.0.1');
  await once(relay, 'listening');
  stack.defer(
    () => new Promise<void>((resolve) => relay.close(() => resolve())),
  );
  const address = relay.address();
  assert.ok(address !== null && typeof address === 'object');
  const { port } = address;
  // The test creates the reaper itself, so it pulls its image as a hold does.
  await present(REAPER_IMAGE);
  const run = randomUUID();
  const body = reaperRequest(
    run,
    {
      ...REAPER_DEFAULTS,
      grace: 0,
      passes: 0,
      firstHolder: 0,
      serverTtl: 1,
      ...settings,
    },
    '/var/run/docker.sock',
    directoryParent(docker.host),
    GONE_CREATOR,
  );
  const since = Math.floor(Date.now() / 1000) - 1;
  const reaper = await docker.containers.create(
    {
      ...body,
      Env: [
        ...(body.Env ?? []),
        `DOCKER_HOST=tcp://host.docker.internal:${port}`,
      ],
      HostConfig: {
        ...body.HostConfig,
        ...(desktop
          ? {}
          : { ExtraHosts: ['host.docker.internal:host-gateway'] }),
      },
    },
    { name: reaperName(run) },
  );
  stack.defer(async () => {
    await (await docker.containers.find(reaper.id))?.remove({ force: true });
  });
  const finished = endedOnce(run, since);
  finished.catch(() => {});
  // The reaper reads the age of a server in whole seconds.
  await setTimeout(1_100);
  await reaper.start();
  return { finished };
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

/**
 * Holds the look of a reaper through `proxy` for the process leases of
 * `fingerprint`: the first list after the start of the sweep lease of that
 * server through the proxy.
 */
function sweepHold(proxy: EngineProxy, fingerprint: string) {
  const starts: string[] = [];
  proxy.intercept('POST', /^\/containers\/[^/]+\/start$/, async ({ path }) => {
    const id = path.split('/')[2] ?? '';
    const name = (await (await docker.containers.find(id))?.inspect())?.Name;
    if (name === `/${sweepLease(fingerprint)}`) starts.push(id);
  });
  return proxy.hold('GET', '/containers/json', 1, async () => {
    const lease = await docker.containers.find(sweepLease(fingerprint));
    return lease !== undefined && starts.includes(lease.id);
  });
}

/**
 * Arrange: what a reaper leaves when it is killed after the create of the
 * sweep lease of `fingerprint` and before its start: a `created` lease.
 * `beforeSweepLeases` runs first.
 */
async function killedSweep(
  fingerprint: string,
  beforeSweepLeases: () => Promise<void> = async () => {},
): Promise<void> {
  await beforeSweepLeases();
  await docker.containers.create(
    {
      Image: 'busybox:1.37.0',
      Entrypoint: ['cat'],
      Cmd: [],
      OpenStdin: true,
      StdinOnce: true,
      AttachStdin: true,
      Labels: {
        'dev.zukhruf.testing.lease': 'sweep',
        'dev.zukhruf.testing.lease.server': fingerprint,
      },
      HostConfig: { AutoRemove: true },
    },
    { name: sweepLease(fingerprint) },
  );
}

/**
 * Records whether the subject that runs through `proxy` removes the sweep
 * lease `id`. A process or sweep of another tree on the engine can remove that
 * lease first (#3221), and only a removal through this proxy, of a lease that
 * was still there, proves the subject removed it. A skip needs positive
 * evidence of the other removal (the subject sent no request about the lease,
 * and the lease is gone), so a subject that leaves the lease fails instead of
 * passing as inconclusive.
 */
function leaseRemoval(proxy: EngineProxy, id: string) {
  let removed = false;
  proxy.intercept('DELETE', `/containers/${id}`, async () => {
    if (await exists(id)) removed = true;
  });
  return {
    /** Skips `t` as inconclusive with `foreign`, or asserts the removal; resolves to whether `t` goes on. */
    async asserted(t: TestContext, foreign: string): Promise<boolean> {
      const reached = proxy.requests.some(
        ({ path }) =>
          path === `/containers/${id}` || path.startsWith(`/containers/${id}/`),
      );
      if (!reached && !(await exists(id))) {
        t.skip(`inconclusive: ${foreign}`);
        return false;
      }
      assert.equal(removed, true);
      return true;
    },
  };
}

test('a test file whose tests use several testbeds, a host directory and a database runs under a plain node --test, with no global setup and no --test-force-exit, and its process exits by itself after its tests', async (t) => {
  // Arrange: each testbed and fixture connects its own Docker client, and on
  // an ssh:// engine each of them and the testbed's host share one SSH
  // connection of the process (@zukhruf/ssh share()).
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-testing-plain-',
  );
  const statePath = join(directory.path, 'state.json');
  const file = join(directory.path, 'plain.test.ts');
  await writeFile(
    file,
    `
    import { test } from 'node:test';
    import { writeFile } from 'node:fs/promises';
    import { DockerTestbed } from ${library};
    import { Postgres } from ${JSON.stringify(new URL('../databases/postgres.ts', import.meta.url).href)};
    import { runId } from ${runModule};
    test('several testbeds', { timeout: 280000 }, async () => {
      const first = new DockerTestbed({ environment: process.env });
      const second = new DockerTestbed({ environment: process.env });
      const fixture = await first.directory();
      await fixture.writeFile('note.txt', 'owned');
      const container = await second.start({ Image: 'alpine:latest', Cmd: ['sleep', '600'] });
      await using database = await new Postgres({ environment: process.env }).database();
      await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ run: runId, container: container.id, path: fixture.path, database: database.database }));
    });
  `,
  );

  // Act
  const run = await new Command(process.execPath, ['--test', file], {
    env: childEnvironment(),
    name: 'node --test',
    clock: globalThis,
  }).run({ signal: t.signal });

  // Assert: it ended on its own, before the limit of this test.
  assert.equal(run.exitCode, 0, run.output);
  const state = await readState<{ run: string; container: string }>(
    t,
    statePath,
  );
  await reaped(t, async () =>
    assert.equal(await exists(state.container), false),
  );
});

test('a test file that imports the Docker area and makes testbeds and fixtures but creates nothing makes no engine call, so it passes with no engine', async (t) => {
  // Arrange: an engine that does not exist. Every project runs the same
  // plain node --test, so a test file that never uses Docker must not need one.
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-testing-no-engine-',
  );
  const file = join(directory.path, 'no-engine.test.ts');
  await writeFile(
    file,
    `
    import { test } from 'node:test';
    import { DockerTestbed } from ${library};
    import { Postgres } from ${JSON.stringify(new URL('../databases/postgres.ts', import.meta.url).href)};
    test('no Docker', () => {
      new DockerTestbed({ environment: process.env });
      new Postgres({ environment: process.env });
    });
  `,
  );

  // Act
  const run = await new Command(process.execPath, ['--test', file], {
    env: {
      ...childEnvironment(),
      // A selected context wins over DOCKER_HOST.
      DOCKER_CONTEXT: undefined,
      DOCKER_HOST: `unix://${join(directory.path, 'no-engine.sock')}`,
    },
    name: 'node --test',
    clock: globalThis,
  }).run({ signal: t.signal });

  // Assert
  assert.equal(run.exitCode, 0, run.output);
});

// Each test process below is a run of its own (ADR 0048), and its reaper removes only its own run, so they run at the same time.
describe('the run of a test process', () => {
  void test.each(
    ['failure', 'timeout', 'SIGINT', 'SIGTERM', 'lost engine'] as const,
    (mode) =>
      test(
        mode === 'lost engine'
          ? "a test process whose engine stops answering before it ends exits cleanly, and the reaper removes the run's containers and volumes"
          : `the reaper cleans an interrupted run (${mode}) and preserves another run's containers and volumes`,
        {
          skip:
            mode === 'lost engine'
              ? proxyless
              : mode === 'SIGINT' || mode === 'SIGTERM'
                ? signals
                : false,
        },
        async (t) => {
          await using directory = await new TemporaryFiles().directory(
            'zukhruf-testing-cleanup-',
          );
          // Another run's container and volume: the sweep must match the run id,
          // not only the label.
          // This process is that run.
          const unrelated = new DockerTestbed({ environment: process.env });
          await using sentinel = await unrelated.start({
            Image: 'alpine:latest',
            Cmd: ['sleep', '600'],
          });
          await using sentinelVolume = await unrelated.volume();
          const statePath = join(directory.path, 'state.json');
          const file = join(directory.path, 'worker.test.ts');
          // In lost engine mode the run's engine is a proxy, which stops before
          // the test process ends: the hold of the test process ends with it.
          await using proxy =
            mode === 'lost engine'
              ? await EngineProxy.start(engine)
              : undefined;
          const stopped = join(directory.path, 'stopped');
          await writeFile(
            file,
            workerSource(
              statePath,
              [
                mode === 'lost engine'
                  ? `await t.waitFor(() => { if (!existsSync(${JSON.stringify(stopped)})) throw new Error('the proxy has not stopped'); }, { timeout: 80_000 });`
                  : '',
                mode === 'failure'
                  ? "throw new Error('intentional assertion failure');"
                  : mode === 'lost engine'
                    ? ''
                    : 'await setTimeout(120_000);',
              ].join('\n'),
              mode === 'timeout' ? 30_000 : 90_000,
            ),
          );
          const env = proxy ? proxiedEnvironment(proxy) : childEnvironment();
          const run = await started(
            ['--test', '--test-timeout=90000', file],
            env,
          );
          // Disposed after the end of the run, which then creates nothing more.
          await using leftovers = new AsyncDisposableStack();
          await using cleanup = new AsyncDisposableStack();
          cleanup.defer(async () => {
            run.child.signal('SIGKILL');
            await run.child.ended;
          });

          const state = await readState<State>(t, statePath);
          leftovers.defer(() => removeLeftovers(state));
          assert.ok(state.anonymousVolumes.length > 0);
          assert.ok(state.generalVolumes.length > 0);
          if (mode === 'SIGINT' || mode === 'SIGTERM') run.child.signal(mode);
          if (proxy) {
            await proxy.close();
            await writeFile(stopped, '');
          }
          const { exitCode: code } = await run.child.ended;
          // With its engine gone, the test passed and the process ended.
          if (proxy) assert.equal(code, 0, run.output());
          else assert.notEqual(code, 0, run.output());
          const ended = state;
          await reaped(t, async () => {
            for (const id of [ended.id, ended.general])
              assert.equal(await exists(id), false, run.output());
            for (const name of [
              ended.volume,
              ...ended.anonymousVolumes,
              ...ended.generalVolumes,
            ])
              assert.equal(
                await volumeExists(name),
                false,
                `the run left volume ${name}: ${run.output()}`,
              );
            // The reaper removes the directory after its first pass. Docker
            // validates the remote path. This probe never creates the source.
            await assert.rejects(
              docker.containers.run({
                Image: 'alpine:latest',
                Cmd: ['true'],
                HostConfig: {
                  Mounts: [
                    { Type: 'bind', Source: ended.path, Target: '/fixture' },
                  ],
                },
              }),
              BindSourceNotFoundError,
            );
          });
          assert.equal(await running(sentinel.id), true);
          assert.equal(await volumeExists(sentinelVolume.name), true);
        },
      ),
  );

  test(
    'a create that the engine finishes after its test process was killed and after the first pass of the reaper is removed by a re-check pass, with no later run',
    { skip: proxyless },
    async (t) => {
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-testing-late-create-',
      );
      const statePath = join(directory.path, 'state.json');
      const file = join(directory.path, 'worker.test.ts');
      // The image must not be pulled behind the held create.
      await present('alpine:latest');
      // A slow create, such as one on a busy engine: the engine has the
      // request, and it creates the container after the test removes the gate.
      // Disposed after the proxy, which waits until the engine answered the
      // held create: then its container is listed.
      await using leftovers = new AsyncDisposableStack();
      await using proxy = await EngineProxy.start(engine);
      const late = randomUUID();
      const gate = proxy.hold('POST', '/containers/create', 1, ({ body }) => {
        const { Labels } = JSON.parse(body);
        return Labels?.['dev.zukhruf.testing.probe'] === late;
      });
      // The first pass of the reaper removes the early container: the late
      // create reaches the engine after that pass listed the run.
      await writeFile(
        file,
        `
      import { test } from 'node:test';
      import { writeFile } from 'node:fs/promises';
      import { DockerTestbed } from ${library};
      import { runId } from ${runModule};
      test('a slow create', { timeout: 150000 }, async () => {
        const testbed = new DockerTestbed({ environment: process.env });
        const early = await testbed.start({ Image: 'alpine:latest', Cmd: ['sleep', '600'] });
        await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ run: runId, pid: process.pid, early: early.id }));
        await testbed.start({ Image: 'alpine:latest', Cmd: ['sleep', '600'], Labels: { 'dev.zukhruf.testing.probe': ${JSON.stringify(late)} } });
      });
    `,
      );
      const env = proxiedEnvironment(proxy);
      let run: string | undefined;
      const killed = await started(['--test', file], env);
      let worker: number | undefined;
      try {
        const ended = killed.child.ended.then((end) => {
          throw new Error(
            `the run ended with ${end.exitCode ?? end.signal} before its late create reached the engine:\n${killed.output()}`,
          );
        });
        ended.catch(() => {});
        const state = await Promise.race([
          readState<Omit<SmallState, 'id'> & { early: string }>(t, statePath),
          ended,
        ]);
        run = state.run;
        worker = state.pid;
        // The kill comes while the engine still has the late create.
        await Promise.race([gate.reached, ended]);
        process.kill(worker, 'SIGKILL');
        assert.notEqual(
          (await killed.child.ended).exitCode,
          0,
          killed.output(),
        );
        const label = `dev.zukhruf.testing.run=${state.run}`;
        // The engine created the run's reaper before the early container, so
        // the events from that second of the engine's own clock on hold each
        // event of both containers, however late the stream attaches.
        const [reaper] = await docker.containers.list({
          all: true,
          filters: { label: [`${REAPER_LABEL}=${state.run}`] },
        });
        const since = reaper?.Created;
        assert.ok(
          reaper !== undefined && since !== undefined,
          'the run has its reaper',
        );

        // The engine filters labels with AND, so the stream has all
        // containers and the loop picks the run's and its reaper's.
        const seen: { action: string | undefined; id: string | undefined }[] =
          [];
        for await (const { Action, Actor } of docker.events({
          since,
          filters: { type: ['container'], event: ['create', 'destroy'] },
          signal: t.signal,
        })) {
          if (Actor?.ID === reaper.Id) {
            assert.notEqual(
              Action,
              'destroy',
              `the reaper ended before it removed the late container: ${JSON.stringify(seen)}`,
            );
            continue;
          }
          if (Actor?.Attributes?.['dev.zukhruf.testing.run'] !== state.run)
            continue;
          // A lease of the run, such as the creator lease of its reaper
          // (ADR 0033), is not an object of a test.
          if (Actor.Attributes['dev.zukhruf.testing.lease'] !== undefined)
            continue;
          if (Actor?.ID === state.early) {
            if (Action === 'destroy') gate.release();
            continue;
          }
          seen.push({ action: Action, id: Actor?.ID });
          if (Action === 'destroy') break;
        }
        const created = seen[0]?.id;
        assert.notEqual(
          created,
          undefined,
          'the engine created the late container',
        );
        assert.deepEqual(seen, [
          { action: 'create', id: created },
          { action: 'destroy', id: created },
        ]);
        assert.deepEqual(await labelled(label), []);
      } finally {
        killed.child.signal('SIGKILL');
        if (worker !== undefined && alive(worker))
          process.kill(worker, 'SIGKILL');
        // Never leave the create held.
        gate.release();
        leftovers.defer(async () => {
          if (run === undefined) return;
          for (const id of await labelled(`dev.zukhruf.testing.run=${run}`))
            await removeContainer(id);
        });
      }
    },
  );

  test('a reaper of another run that was left created is started by the reaper of the next run on its engine, and its run’s objects go; a younger created reaper, and a running reaper of another run with its objects, stay', async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-created-reaper-',
    );
    const stale = randomUUID();
    const live = randomUUID();
    await present(REAPER_IMAGE);
    await present('alpine:latest');
    await using objects = new AsyncDisposableStack();
    const owned = async (run: string) => {
      const container = await docker.containers.create({
        Image: 'alpine:latest',
        Cmd: ['sleep', '600'],
        Labels: { 'dev.zukhruf.testing.run': run },
      });
      objects.defer(() => removeContainer(container.id));
      await container.start();
      const { name } = await docker.volumes.create({
        Labels: { 'dev.zukhruf.testing.run': run },
      });
      objects.defer(() => removeVolume(name));
      return { container: container.id, volume: name };
    };
    const staleObjects = await owned(stale);
    const liveObjects = await owned(live);
    // The reaper of a process that was killed between its create and its
    // start: no operation of the package leaves one, so the test creates it.
    const created = await docker.containers.create(
      reaperRequest(
        stale,
        {
          ...REAPER_DEFAULTS,
          grace: 300,
          interval: 200,
          passes: 1,
          // Its window to be started is twice this: 4 s, less than the run below takes.
          requestTimeout: 2_000,
          firstHolder: 0,
        },
        '/var/run/docker.sock',
        directoryParent(docker.host),
        GONE_CREATOR,
      ),
      { name: reaperName(stale) },
    );
    objects.defer(() => removeContainer(created.id));
    // A reaper whose creator may still start it: its window is 2 h.
    const young = randomUUID();
    const waiting = await docker.containers.create(
      reaperRequest(
        young,
        { ...REAPER_DEFAULTS, requestTimeout: 3_600_000 },
        '/var/run/docker.sock',
        directoryParent(docker.host),
        GONE_CREATOR,
      ),
      { name: reaperName(young) },
    );
    objects.defer(() => removeContainer(waiting.id));
    const holding = await reaperHolder(t, live);
    objects.defer(async () => {
      holding.child.signal('SIGKILL');
      await holding.child.ended;
    });
    const liveReaper = await docker.containers.find(reaperName(live));
    assert.ok(liveReaper);
    objects.defer(() => removeContainer(liveReaper.id));
    const statePath = join(directory.path, 'state.json');
    const file = join(directory.path, 'worker.test.ts');
    await writeFile(file, smallWorkerSource(statePath, ''));

    await passed(t, ['--test', file], {
      env: childEnvironment(),
    });

    await waitFor(
      async () => {
        assert.equal(await reaperEnded(created.id, stale), true);
        assert.equal(await exists(staleObjects.container), false);
        assert.equal(await volumeExists(staleObjects.volume), false);
      },
      { signal: t.signal, interval: 200 },
    );
    assert.equal((await waiting.inspect()).State?.Status, 'created');
    assert.equal(await running(liveReaper.id), true);
    assert.equal(await running(liveObjects.container), true);
    assert.equal(await volumeExists(liveObjects.volume), true);
  });

  test('the reaper removes a container and a volume that carry only the run’s labels when its test process ends, and keeps a shared server that carries the run’s label', async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-labels-',
    );
    const statePath = join(directory.path, 'state.json');
    const file = join(directory.path, 'worker.test.ts');
    // The test removes the shared server through this label: the reaper
    // keeps it.
    const scope = randomUUID();
    const verification = `dev.zukhruf.testing.verification=${scope}`;
    // Another Docker client, such as a sandbox launcher, creates the container
    // and the volume: only the labels of docker.defaults() tie them to the run.
    await writeFile(
      file,
      `
      import { test } from 'node:test';
      import { writeFile } from 'node:fs/promises';
      import { Docker } from ${client};
      import { DockerTestbed } from ${library};
      test('resources that the run owns through its labels', { timeout: 150000 }, async () => {
        const docker = new DockerTestbed({ environment: process.env });
        const { Labels: labels } = await docker.defaults();
        const shared = await docker.reuse({ Image: 'alpine:latest', Cmd: ['sleep', '600'], Labels: { ...labels, 'dev.zukhruf.testing.verification': ${JSON.stringify(scope)} } }, { internalPort: 80 });
        await using other = await Docker.connect({ clock: globalThis, environment: process.env });
        const created = await other.containers.create({ Image: 'alpine:latest', Cmd: ['sleep', '600'], Labels: labels });
        await created.start();
        const { name: volume } = await other.volumes.create({ Labels: labels });
        await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ container: created.id, volume, shared: shared.container.id }));
      });
    `,
    );
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      for (const id of await labelled(verification)) await removeContainer(id);
    });

    await passed(t, ['--test', file], {
      env: childEnvironment(),
    });
    const state = await readState<LabelState>(t, statePath);
    cleanup.defer(async () => {
      await removeContainer(state.container);
      await removeVolume(state.volume);
    });

    await reaped(t, async () => {
      assert.equal(await exists(state?.container ?? ''), false);
      assert.equal(await volumeExists(state?.volume ?? ''), false);
    });
    assert.equal(await running(state.shared), true);
  });

  test('the reaper removes a container and a volume of a test process that only read docker.defaults(), when the process ends', async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-defaults-',
    );
    const statePath = join(directory.path, 'state.json');
    const file = join(directory.path, 'worker.test.ts');
    // A sandbox launcher reads the labels and creates everything through its
    // own Docker client: the test process makes no other acquisition.
    await present('alpine:latest');
    await writeFile(
      file,
      `
      import { test } from 'node:test';
      import { writeFile } from 'node:fs/promises';
      import { Docker } from ${client};
      import { DockerTestbed } from ${library};
      test('resources of another Docker client', { timeout: 150000 }, async () => {
        const { Labels: labels } = await new DockerTestbed({ environment: process.env }).defaults();
        await using other = await Docker.connect({ clock: globalThis, environment: process.env });
        const created = await other.containers.create({ Image: 'alpine:latest', Cmd: ['sleep', '600'], Labels: labels });
        await created.start();
        const { name: volume } = await other.volumes.create({ Labels: labels });
        await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ container: created.id, volume }));
      });
    `,
    );
    await using cleanup = new AsyncDisposableStack();

    await passed(t, ['--test', file], { env: childEnvironment() });
    const state = await readState<Omit<LabelState, 'shared'>>(t, statePath);
    cleanup.defer(async () => {
      await removeContainer(state.container);
      await removeVolume(state.volume);
    });

    const ended = state;
    await reaped(t, async () => {
      assert.equal(await exists(ended.container), false);
      assert.equal(await volumeExists(ended.volume), false);
    });
  });

  test('two processes that send the same request get one server, whatever their version', async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-one-request-',
    );
    const probe = randomUUID();
    const env = childEnvironment();
    const ids: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      for (const id of ids) await removeContainer(id);
    });

    ids.push(
      await reusedAndExited(
        t,
        directory.path,
        await anotherVersion(directory.path, `${manifest.version}-next.0`),
        probe,
        env,
      ),
    );

    ids.push(
      await reusedAndExited(t, directory.path, JSON.parse(library), probe, env),
    );

    assert.equal(ids[1], ids[0]);
  });

  test('a server younger than the TTL is kept', async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-young-',
    );
    const env = childEnvironment();
    const ids: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      for (const id of ids) await removeContainer(id);
    });

    // A process of another version: before ADR 0019, the run below removed its server.
    const server = await reusedAndExited(
      t,
      directory.path,
      await anotherVersion(directory.path, `${manifest.version}-next.0`),
      randomUUID(),
      env,
    );
    ids.push(server);
    await unleased(t, await fingerprintOf(server));
    const statePath = join(directory.path, 'state.json');
    const file = join(directory.path, 'worker.test.ts');
    await writeFile(file, smallWorkerSource(statePath, ''));

    await passed(t, ['--test', file], { env });
    ids.push((await readState<SmallState>(t, statePath)).id);

    assert.equal(await running(server), true);
  });
});

// The tests below run at the same time as the others: a sweep eight days ahead removes every server past the TTL that no live lease holds, and each test keeps its own server under a live lease until its sweep holds that server's sweep lease (see the note "Each test below reuses a server with its own probe label"), and one waits on a fixed window of real time.

test(
  'a server older than the TTL with no process lease is removed when a run that used Docker ends',
  { skip: proxyless },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-expired-',
    );
    const env = childEnvironment();
    const ids: string[] = [];
    // A live process of another server: its lease must not keep this server.
    const other = await holder(t, directory.path, randomUUID(), env);
    ids.push(other.id);
    // Not a shared server: the sweep must not select it.
    const container = await docker.containers.create({
      Image: 'alpine:latest',
      Cmd: ['sleep', '3600'],
      Labels: { 'dev.zukhruf.testing.probe': randomUUID() },
    });
    ids.push(container.id);
    // A shared server of a version before ADR 0019: this version does not see it.
    const older = await docker.containers.create({
      Image: 'alpine:latest',
      Cmd: ['sleep', '3600'],
      Labels: {
        'dev.zukhruf.testing.shared': '1',
        'dev.zukhruf.testing.probe': randomUUID(),
      },
    });
    ids.push(older.id);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await other.child.ended;
      for (const id of ids) await removeContainer(id);
    });

    const server = await reusedAndExited(
      t,
      directory.path,
      JSON.parse(library),
      randomUUID(),
      env,
    );
    ids.push(server);
    const fingerprint = await fingerprintOf(server);
    await unleased(t, fingerprint);
    // Six days later, the server is younger than its TTL.
    const askedEarly = await sweep([fingerprint], {
      serverTtl: REAPER_DEFAULTS.serverTtl - 6 * DAY,
    });
    const keptEarly = await exists(server);

    await sweep([fingerprint], {});

    assert.deepEqual(askedEarly, new Set());
    assert.equal(keptEarly, true);
    assert.equal(await exists(server), false);
    assert.equal(await exists(container.id), true);
    assert.equal(await exists(older.id), true);
  },
);

test(
  'a server older than the TTL with a live process lease is kept, for each server that the process uses',
  { skip: proxyless },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-leased-',
    );
    const statePath = join(directory.path, 'state.json');
    const file = join(directory.path, 'two-servers.ts');
    await writeFile(
      file,
      `
    const { DockerTestbed } = await import(${library});
    const { writeFile } = await import('node:fs/promises');
    const docker = new DockerTestbed({ environment: process.env });
    const reuse = (probe) => docker.reuse({ Image: 'alpine:latest', Cmd: ['sleep', '3600'], Labels: { 'dev.zukhruf.testing.probe': probe } }, { internalPort: 80 });
    const first = await reuse(${JSON.stringify(randomUUID())});
    const second = await reuse(${JSON.stringify(randomUUID())});
    await writeFile(${JSON.stringify(statePath)}, JSON.stringify([first.container.id, second.container.id]));
    for await (const _ of process.stdin);
  `,
    );
    const child = await new Command(process.execPath, [file], {
      name: 'holder',
      env: childEnvironment(),
      clock: globalThis,
    }).start({ stdout: 'inherit', stderr: 'inherit' });
    let servers: string[] = [];
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      child.signal('SIGKILL');
      await child.ended;
      for (const server of servers) await removeContainer(server);
    });

    servers = await readState<string[]>(t, statePath);

    const fingerprints = await Promise.all(servers.map(fingerprintOf));

    const asked = await sweep(fingerprints, {});

    assert.deepEqual(asked, new Set(fingerprints));
    for (const server of servers) assert.equal(await running(server), true);
  },
);

test(
  'a server older than the TTL whose holder was killed is removed',
  { skip: proxyless || signals },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-killed-holder-',
    );
    const other = await holder(
      t,
      directory.path,
      randomUUID(),
      childEnvironment(),
    );
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await removeContainer(other.id);
    });

    other.child.signal('SIGKILL');
    await other.child.ended;
    const fingerprint = await fingerprintOf(other.id);
    await unleased(t, fingerprint);

    await sweep([fingerprint], {});

    assert.equal(await exists(other.id), false);
  },
);

test(
  'the process lease of a test process is gone after the process is killed',
  { skip: signals },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-killed-lease-',
    );
    const other = await holder(
      t,
      directory.path,
      randomUUID(),
      childEnvironment(),
    );
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await removeContainer(other.id);
    });

    const fingerprint = await fingerprintOf(other.id);
    assert.equal((await processLeases(fingerprint)).length, 1);

    other.child.signal('SIGKILL');
    await other.child.ended;

    await unleased(t, fingerprint);
  },
);

test(
  'a reaper keeps an expired server whose test process takes its process lease while the reaper holds the sweep lease and has not listed the process leases yet',
  { skip: proxyless },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-sweep-order-',
    );
    await using stack = new AsyncDisposableStack();
    const probe = randomUUID();
    const env = childEnvironment();
    const keeper = await holder(t, directory.path, probe, env);
    const server = keeper.id;
    const fingerprint = await fingerprintOf(server);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      keeper.child.signal('SIGKILL');
      await removeContainer(server);
    });

    await ended(t, keeper, fingerprint);
    const proxy = stack.use(await EngineProxy.start(engine));
    const listing = sweepHold(proxy, fingerprint);
    stack.defer(() => listing.release());
    const { finished } = await proxiedReaper(stack, proxy, [fingerprint], {});
    assert.equal(
      await untilAborted(
        Promise.race([
          listing.reached.then(() => 'reached'),
          finished.then(() => 'ended'),
        ]),
        t.signal,
      ),
      'reached',
      'the reaper must hold the sweep lease of the server',
    );
    const held = await listing.reached;
    const lease = await docker.containers.find(sweepLease(fingerprint));
    assert.ok(lease, 'the reaper holds the sweep lease');
    const start = proxy.requests.findIndex(
      ({ method, path }) =>
        method === 'POST' && path === `/containers/${lease.id}/start`,
    );
    assert.ok(
      start !== -1 && proxy.requests.indexOf(held) > start,
      'the held list comes after the start of the sweep lease',
    );
    const holding = holder(t, directory.path, probe, env);
    holding.catch(() => {});
    await waitFor(
      async () => assert.equal((await processLeases(fingerprint)).length, 1),
      { signal: t.signal, interval: 100 },
    );

    listing.release();
    const other = await holding;
    cleanup.defer(() => {
      other.child.signal('SIGKILL');
    });

    await finished;
    assert.equal(other.id, server);
    assert.equal(await running(server), true);
  },
);

test(
  'a reaper whose removal of an expired shared server fails keeps that server and ends once',
  { skip: proxyless },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-refused-removal-',
    );
    await using stack = new AsyncDisposableStack();
    const other = await holder(
      t,
      directory.path,
      randomUUID(),
      childEnvironment(),
    );
    const server = other.id;
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await removeContainer(server);
    });

    const fingerprint = await fingerprintOf(server);
    await ended(t, other, fingerprint);
    const proxy = stack.use(await EngineProxy.start(engine));
    proxy.intercept('DELETE', `/containers/${server}`, () => {
      throw new Error('The engine refuses this removal.');
    });

    const { finished } = await proxiedReaper(stack, proxy, [fingerprint], {});

    await finished;
    assert.ok(
      proxy.requests.some(
        ({ method, path }) =>
          method === 'DELETE' && path === `/containers/${server}`,
      ),
    );
    assert.equal(await running(server), true);
  },
);

test('a process waits for the sweep lease of its server, and then gets a running server', async (t) => {
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-testing-sweep-wait-',
  );
  const probe = randomUUID();
  const env = childEnvironment();
  const ids: string[] = [];
  const other = await holder(t, directory.path, probe, env);
  const server = other.id;
  ids.push(server);
  const fingerprint = await fingerprintOf(server);
  const statePath = join(directory.path, 'waiting.json');
  const file = join(directory.path, 'waiting.ts');
  await writeFile(file, holdingSource(JSON.parse(library), statePath, probe));
  let lease: EngineLease | undefined;
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await lease?.[Symbol.asyncDispose]();
    other.child.signal('SIGKILL');
    for (const id of ids) await removeContainer(id);
  });

  await ended(t, other, fingerprint);
  // A reaper that found no process lease of the server, and removes it.
  lease = await sweepLeaseOf(fingerprint);
  await removeContainer(server);
  const waiting = await started([file], env);
  cleanup.defer(() => {
    waiting.child.signal('SIGKILL');
  });
  await waitFor(
    async () => assert.equal((await processLeases(fingerprint)).length, 1),
    { signal: t.signal, interval: 100 },
  );
  // A fixed window: it proves that the process does not get the server
  // while the sweep lease lives, and it gets one in well under 5 s without it.
  await setTimeout(5_000);
  const proceededBeforeRelease = existsSync(statePath);

  await lease[Symbol.asyncDispose]();
  lease = undefined;
  const { id } = await readState<{ id: string }>(t, statePath);
  ids.push(id);

  assert.equal(proceededBeforeRelease, false, waiting.output());
  assert.notEqual(id, server);
  assert.equal(await running(id), true);
});

test(
  'two reapers that sweep one expired server at once both end, and the server is removed',
  { skip: proxyless },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-two-sweeps-',
    );
    const other = await holder(
      t,
      directory.path,
      randomUUID(),
      childEnvironment(),
    );
    const server = other.id;
    const fingerprint = await fingerprintOf(server);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await removeContainer(server);
    });

    await ended(t, other, fingerprint);

    await Promise.all([sweep([fingerprint], {}), sweep([fingerprint], {})]);

    assert.equal(await exists(server), false);
    assert.equal(await exists(sweepLease(fingerprint)), false);
  },
);

test(
  'a sweep lease that a killed sweep left created does not stop a test process of its server',
  { skip: proxyless || signals },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-stale-sweep-',
    );
    const probe = randomUUID();
    const env = childEnvironment();
    const ids: string[] = [];
    const other = await holder(t, directory.path, probe, env);
    const server = other.id;
    ids.push(server);
    const fingerprint = await fingerprintOf(server);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await other.child.ended;
      await (
        await docker.containers.find(sweepLease(fingerprint))
      )?.remove({ force: true });
      for (const id of ids) await removeContainer(id);
    });

    // A sweep that finds the sweep lease created removes it. With the
    // server gone, no sweep looks at its sweep lease again, so only the
    // test process below can remove the stale lease.
    await killedSweep(fingerprint, () => removeContainer(server));
    const stale = await docker.containers.find(sweepLease(fingerprint));
    assert.ok(stale);
    await using proxy = await EngineProxy.start(engine);
    const removal = leaseRemoval(proxy, stale.id);

    const reused = await reusedAndExited(
      t,
      directory.path,
      JSON.parse(library),
      probe,
      proxiedEnvironment(proxy),
    );
    ids.push(reused);

    if (
      !(await removal.asserted(
        t,
        'another process removed the stale sweep lease',
      ))
    )
      return;
    assert.notEqual(reused, server);
    assert.equal(await running(reused), true);
    assert.equal(await exists(stale.id), false);
  },
);

test(
  'a sweep lease that a killed sweep left created does not stop the next sweep from removing its server',
  { skip: proxyless },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-stale-sweep-teardown-',
    );
    const other = await holder(
      t,
      directory.path,
      randomUUID(),
      childEnvironment(),
    );
    const server = other.id;
    const fingerprint = await fingerprintOf(server);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await other.child.ended;
      await (
        await docker.containers.find(sweepLease(fingerprint))
      )?.remove({ force: true });
      await removeContainer(server);
    });

    await killedSweep(fingerprint);
    const stale = await docker.containers.find(sweepLease(fingerprint));
    assert.ok(stale);
    await ended(t, other, fingerprint);

    await sweep([fingerprint], { leasePatience: 500 });

    assert.equal(await exists(server), false);
    assert.equal(
      await docker.containers.find(sweepLease(fingerprint)),
      undefined,
    );
  },
);

test(
  'a reaper that finds another sweep of the same server running for longer than it waits keeps that server and ends',
  { skip: proxyless },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-long-sweep-',
    );
    const other = await holder(
      t,
      directory.path,
      randomUUID(),
      childEnvironment(),
    );
    const server = other.id;
    const fingerprint = await fingerprintOf(server);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await removeContainer(server);
    });

    await ended(t, other, fingerprint);
    const lease = await sweepLeaseOf(fingerprint);
    cleanup.defer(() => lease[Symbol.asyncDispose]());

    const asked = await sweep([fingerprint], {
      sweepWait: 2000,
      leasePatience: 500,
    });

    assert.deepEqual(asked, new Set([fingerprint]));
    assert.equal(await running(server), true);
  },
);

test(
  'a sweep lease that ended and was not removed does not stop the next sweep from removing its server',
  { skip: proxyless },
  async (t) => {
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-testing-ended-sweep-',
    );
    const other = await holder(
      t,
      directory.path,
      randomUUID(),
      childEnvironment(),
    );
    const server = other.id;
    const fingerprint = await fingerprintOf(server);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      other.child.signal('SIGKILL');
      await removeContainer(sweepLease(fingerprint));
      await removeContainer(server);
    });

    await ended(t, other, fingerprint);
    // A lease whose removal the engine did not finish, such as one it left
    // dead: no operation of the package leaves one, so the test makes it.
    const stale = await docker.containers.create(
      {
        Image: 'busybox:1.37.0',
        Cmd: ['true'],
        Labels: { 'dev.zukhruf.testing.probe': fingerprint },
      },
      { name: sweepLease(fingerprint) },
    );
    await stale.start();
    await stale.wait({ condition: 'not-running', signal: t.signal });
    assert.equal((await stale.inspect()).State?.Status, 'exited');

    await sweep([fingerprint], {});

    assert.equal(await exists(server), false);
    assert.equal(await exists(stale.id), false);
  },
);
