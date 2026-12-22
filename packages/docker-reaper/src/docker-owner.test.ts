import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { type Socket, connect as connectSocket, createServer } from 'node:net';
import { join } from 'node:path';
import { describe } from 'node:test';

import { type Container, Docker, ImageNotFoundError } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { DockerOwner, LeaseLostError } from './index.ts';

const IMAGE = 'busybox:1.37.0';
const IMAGES = { lease: IMAGE, reaper: 'docker:28.5.2-cli' };
const TEST_LABEL = 'dev.zukhruf.docker-reaper.test';
const OWNER_LABEL = 'dev.zukhruf.docker-reaper.owner.v1';
const REAPER_LABEL = 'dev.zukhruf.docker-reaper.reaper.v1';

/** Why a test with a relay cannot run: the relay needs an engine on a Unix socket. */
const skip = await (async () => {
  await using docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  return docker.host.startsWith('unix://')
    ? false
    : `the engine ${docker.host} has no Unix socket here`;
})();

/** One test's client of the shared engine. Its label is its own, and its disposal removes what has the label. */
async function engine(signal: AbortSignal) {
  const docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
    signal,
  });
  for (const image of Object.values(IMAGES))
    if ((await docker.images.inspect(image, { signal })) === undefined)
      await docker.images.pull(image, { signal });
  const run = randomUUID();
  const labels = { [TEST_LABEL]: run };
  const filters = { label: [`${TEST_LABEL}=${run}`] };
  const containers = () => docker.containers.list({ all: true, filters });
  const volumes = () => docker.volumes.list({ filters });
  const networks = () => docker.networks.list({ filters });
  const images = () => docker.images.list({ filters });
  return {
    docker,
    run,
    labels,
    containers,
    /** What is left of the kinds that have no process. */
    objects: async () => [
      ...(await volumes()).map(({ Name }) => Name),
      ...(await networks()).map(({ Name }) => Name),
      ...(await images()).map(({ Id }) => Id),
    ],
    async [Symbol.asyncDispose]() {
      for (const { Id } of await containers())
        await (
          await docker.containers.find(Id)
        )?.remove({ force: true, v: true });
      for (const { Name } of await volumes())
        await (await docker.volumes.find(Name))?.remove();
      for (const { Id } of await networks())
        await (await docker.networks.find(Id ?? ''))?.remove();
      for (const { Id } of await images())
        await docker.images.remove(Id, { force: true });
      await docker[Symbol.asyncDispose]();
    },
  };
}

/** The variables that select the engine of this test run, and the options of its Node.js. */
const CHILD_VARIABLES = Object.fromEntries(
  [
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'NODE_OPTIONS',
  ].flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value]];
  }),
);

/** Starts a process that has `owner`, and runs `body`. */
function owner(
  body: string,
  { labels }: { labels: Record<string, string> },
  signal: AbortSignal,
  environment: Record<string, string> = {},
) {
  const program = `
    import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
    import { DockerOwner } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const docker = await Docker.connect({ clock: globalThis, environment: process.env });
    const owner = new DockerOwner({ docker, images: ${JSON.stringify(IMAGES)}, labels: ${JSON.stringify(labels)} });
    ${body}`;
  return new Command(
    process.execPath,
    ['--input-type=module', '--eval', program],
    {
      name: 'the owner',
      env: { ...CHILD_VARIABLES, ...environment },
      clock: globalThis,
    },
  ).start({ stderr: 'inherit', signal });
}

/** Waits until the test has only `count` containers. */
async function left(
  { containers }: { containers(): Promise<unknown[]> },
  count: number,
  signal: AbortSignal,
) {
  while ((await containers()).length > count) signal.throwIfAborted();
  assert.equal((await containers()).length, count);
}

/** Waits until only the objects `names` are left of the kinds that have no process. */
async function objectsLeft(
  { objects }: { objects(): Promise<unknown[]> },
  names: readonly string[],
  signal: AbortSignal,
) {
  while ((await objects()).length > names.length) signal.throwIfAborted();
  assert.deepEqual(await objects(), names);
}

async function aborted(signal: AbortSignal, limit: AbortSignal) {
  if (!signal.aborted) await once(signal, 'abort', { signal: limit });
}

/** Removes a container as somebody outside of the package does. */
async function removeOutside(docker: Docker, id: string | undefined) {
  assert.ok(id);
  await (await docker.containers.find(id))?.remove({ force: true });
}

/**
 * A relay to the engine's Unix socket. From `keepBack(marker)` on, it keeps
 * back what the engine sends on each connection whose client sent `marker`,
 * before or after the call, and also the end of that connection, until
 * `pass()`. With `hold: 'output'`, the first chunk still passes: it is the
 * answer that opens an attach. `seen` resolves when the engine has sent such an answer.
 */
async function relayTo(engineHost: string, directory: string) {
  const markers = new Map<string, 'answer' | 'output'>();
  const seen = Promise.withResolvers<void>();
  const passed = Promise.withResolvers<void>();
  const sockets = new Set<Socket>();
  // An attach with no input ends its side at once, and the output still comes.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const target = connectSocket(new URL(engineHost).pathname);
    for (const socket of [client, target]) {
      sockets.add(socket);
      socket.on('error', () => {
        client.destroy();
        target.destroy();
      });
    }
    let sent = '';
    let opened = false;
    const isKept = () => markers.keys().some((marker) => sent.includes(marker));
    const opens = () =>
      !opened &&
      markers
        .entries()
        .some(([marker, hold]) => hold === 'output' && sent.includes(marker));
    client.on('data', (chunk: Buffer) => {
      sent += chunk.toString('latin1');
      target.write(chunk);
    });
    target.on('data', (chunk: Buffer) => {
      if (!isKept() || opens()) {
        opened = isKept();
        client.write(chunk);
        return;
      }
      seen.resolve();
      void passed.promise.then(() => client.write(chunk));
    });
    client.on('end', () => target.end());
    target.on('end', () => {
      if (!isKept()) client.end();
    });
  });
  const path = join(directory, 'engine.sock');
  server.listen(path);
  await once(server, 'listening');
  return {
    host: `unix://${path}`,
    keepBack: (marker: string, hold: 'answer' | 'output' = 'answer') =>
      void markers.set(marker, hold),
    seen: seen.promise,
    pass: () => passed.resolve(),
    /** Ends each open connection. */
    cut: () => {
      for (const socket of sockets) socket.destroy();
    },
    async [Symbol.asyncDispose]() {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

/** What only the start of the exec that holds a lease has in its request. */
const EXEC_START = '/exec/';

/** Only the attach to a reaper has no input. */
const REAPER_ATTACH = 'stdin=0';

const SLEEP = { Image: IMAGE, Cmd: ['sleep', '600'] };

const DIND_IMAGE = 'docker:29.9.3-dind';

/** Why a test with an engine of its own cannot run: it reaches the socket of an engine in a container through a folder. */
const skipOwnEngine =
  skip ||
  (process.platform === 'linux'
    ? false
    : 'a folder of this machine does not share a socket with a container');

/**
 * A dockerd with live-restore in a container of its own, with the socket at
 * `socket` in it. `kill()` ends only the daemon, and the containers on it run on.
 */
async function engineOfItsOwn(
  { docker, labels }: { docker: Docker; labels: Record<string, string> },
  {
    directory,
    mountedAt = directory,
    binds = [],
  }: { directory: string; mountedAt?: string; binds?: readonly string[] },
  signal: AbortSignal,
) {
  if ((await docker.images.inspect(DIND_IMAGE, { signal })) === undefined)
    await docker.images.pull(DIND_IMAGE, { signal });
  await mkdir(directory, { recursive: true });
  const container = await docker.containers.create({
    Image: DIND_IMAGE,
    Entrypoint: ['sleep'],
    Cmd: ['infinity'],
    Labels: labels,
    // Init collects the killed daemon, else its pid stays.
    HostConfig: {
      Privileged: true,
      Init: true,
      Binds: [`${directory}:${mountedAt}`, ...binds],
    },
  });
  await container.start();
  const run = async (script: string) => {
    const { exitCode, output } = await container.exec(
      { Cmd: ['sh', '-c', script] },
      { signal },
    );
    assert.equal(exitCode, 0, output);
  };
  const socket = `unix://${mountedAt}/docker.sock`;
  const boot = () =>
    run(`
      dockerd --live-restore --group ${process.getgid?.() ?? 0} --pidfile /run/engine.pid --host ${socket} > /tmp/engine.log 2>&1 &
      until docker --host ${socket} info > /dev/null 2>&1; do
        kill -0 $! || { cat /tmp/engine.log; exit 1; }
        sleep 0.1
      done`);
  await boot();
  const inner = await Docker.connect({
    clock: globalThis,
    host: `unix://${join(directory, 'docker.sock')}`,
  });
  await inner.images.load(await docker.images.save(Object.values(IMAGES)));
  return {
    docker: inner,
    containers: () => inner.containers.list({ all: true }),
    boot,
    kill: () =>
      run(`
        pid=$(cat /run/engine.pid)
        kill -9 $pid
        while kill -0 $pid 2> /dev/null; do sleep 0.05; done
        rm -f /run/engine.pid`),
    [Symbol.asyncDispose]: () => inner[Symbol.asyncDispose](),
  };
}

/** What a process creates with the labels of its owner, one of each kind. The container never starts. */
const CREATE_EACH_KIND = `
  const Labels = await owner.labels();
  await docker.volumes.create({ Labels });
  await docker.networks.create({ Name: 'reaper-' + process.pid + '-' + Date.now(), Labels });
  const created = await docker.containers.create({ Image: ${JSON.stringify(IMAGE)}, Labels });
  await created.commit();
  const first = await owner.container(${JSON.stringify(SLEEP)}, { firstProcess: true });
  await first.container.start();`;

/** A volume with `Labels`, and a container of somebody else that uses it. */
async function volumeInUse(
  docker: Docker,
  Labels: Record<string, string>,
  labels: Record<string, string>,
) {
  const volume = await docker.volumes.create({ Labels });
  const user = await docker.containers.create({
    ...SLEEP,
    Labels: labels,
    HostConfig: {
      Mounts: [{ Type: 'volume', Source: volume.name, Target: '/data' }],
    },
  });
  return { volume, user };
}

/** The only reaper of the owner that gave `Labels`. */
async function findReaper(docker: Docker, Labels: Record<string, string>) {
  const reapers = await docker.containers.list({
    filters: { label: [`${REAPER_LABEL}=${Labels[OWNER_LABEL]}`] },
  });
  assert.equal(reapers.length, 1);
  const reaper = await docker.containers.find(reapers[0]?.Id ?? '');
  assert.ok(reaper);
  return reaper;
}

/** The lines of a reaper for each try that failed and for each event that starts a new one, but for those of a container. */
async function* readTurns(reaper: Container, signal: AbortSignal) {
  for await (const { data } of reaper.followLogs({ signal }))
    for (const line of data.toString().split('\n'))
      if (/ left, again /.test(line) && !line.startsWith('container/'))
        yield line;
}

/** Containers of somebody else that start and go, one after the other, until the disposal. */
function traffic(docker: Docker, Labels: Record<string, string>) {
  const stop = new AbortController();
  let gone = 0;
  const ended = (async () => {
    while (!stop.signal.aborted) {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['true'],
        Labels,
      });
      await container.start();
      await container.remove({ force: true });
      gone++;
    }
  })();
  return {
    /** How many are gone. */
    gone: () => gone,
    async [Symbol.asyncDispose]() {
      stop.abort();
      await ended;
    },
  };
}

const STAY = `await new Promise((resolve) => process.stdin.resume().on('end', resolve));`;

describe('the end of a process', () => {
  test('by SIGKILL leaves neither its running container nor a lease', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using child = await owner(
      `const { container } = await owner.container(${JSON.stringify(SLEEP)});
       await container.start(); console.log('started');
       await new Promise((resolve) => process.stdin.resume().on('end', resolve));`,
      scene,
      t.signal,
    );
    await child.lines()[Symbol.asyncIterator]().next();
    // The container with its lease, and the lease of the owner with its reaper.
    assert.equal((await scene.containers()).length, 4);

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    await left(scene, 0, t.signal);
  });

  test('comes by itself when its only work was a container, and leaves nothing', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);

    // Act
    await using child = await owner(
      `const { container } = await owner.container(${JSON.stringify(SLEEP)});
       await container.start(); console.log(container.id);`,
      scene,
      t.signal,
    );
    const id = (await child.lines()[Symbol.asyncIterator]().next()).value;
    const end = await child.ended;

    // Assert
    assert.equal(end.exitCode, 0);
    assert.equal(typeof id, 'string');
    await left(scene, 0, t.signal);
  });
});

describe('a container', () => {
  test('sees neither the processes of another container of its owner nor those of the host', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    await using first = await mine.container({
      Image: IMAGE,
      Cmd: ['sleep', '601'],
    });
    await using second = await mine.container({
      Image: IMAGE,
      Cmd: ['sleep', '602'],
    });
    await first.container.start();
    await second.container.start();

    // Act
    const { stdout } = await first.container.exec({
      Cmd: ['ps', '-o', 'args'],
    });

    // Assert
    assert.match(stdout, /^sleep 601$/m);
    assert.doesNotMatch(stdout, /sleep 602/);
    assert.doesNotMatch(stdout, /node/);
  });

  test('has the labels of the options, then those of its body, then the one of its owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      docker: scene.docker,
      images: IMAGES,
      labels: { ...scene.labels, 'test.a': 'options', 'test.b': 'options' },
    });

    // Act
    await using leased = await mine.container({
      ...SLEEP,
      Labels: { 'test.b': 'body', [OWNER_LABEL]: 'body' },
      HostConfig: { Memory: 64 * 1024 * 1024 },
    });

    // Assert
    const inspected = await leased.container.inspect();
    const labels = inspected.Config?.Labels ?? {};
    assert.equal(labels['test.a'], 'options');
    assert.equal(labels['test.b'], 'body');
    const lease = await scene.docker.containers.inspect(
      labels[OWNER_LABEL] ?? '',
    );
    assert.equal(lease?.State?.Running, true);
    assert.equal(inspected.HostConfig?.Memory, 64 * 1024 * 1024);
    assert.equal(inspected.HostConfig?.AutoRemove, true);
    assert.equal(inspected.State?.Status, 'created');
  });

  test('that exits by itself ends its lease while the process lives, with no loss', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    await using leased = await mine.container({ Image: IMAGE, Cmd: ['true'] });

    // Act
    await leased.container.start();

    // Assert
    await left(scene, 2, t.signal);
    assert.equal(leased.signal.aborted, false);
    assert.equal(mine.signal.aborted, false);
  });

  test('that somebody removes before its start ends its lease, with no loss', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    await using leased = await mine.container(SLEEP);

    // Act
    await removeOutside(scene.docker, leased.container.id);

    // Assert
    await left(scene, 2, t.signal);
    assert.equal(leased.signal.aborted, false);
  });

  void test.each([['runs'], ['never started']] as const, ([state]) =>
    test(`that ${state} is gone after its disposal, and its lease ends with no loss`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using mine = new DockerOwner({ ...scene, images: IMAGES });
      const leased = await mine.container(SLEEP);
      if (state === 'runs') await leased.container.start();

      // Act
      await leased[Symbol.asyncDispose]();

      // Assert
      assert.equal(
        await scene.docker.containers.find(leased.container.id),
        undefined,
      );
      await left(scene, 2, t.signal);
      assert.equal(leased.signal.aborted, false);
    }),
  );

  test('whose lease somebody removes ends with LeaseLostError, and another one runs on', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    await using cut = await mine.container(SLEEP);
    await using other = await mine.container(SLEEP);
    await cut.container.start();
    await other.container.start();
    const { HostConfig } = await cut.container.inspect();

    // Act
    await removeOutside(
      scene.docker,
      HostConfig?.PidMode?.replace('container:', ''),
    );

    // Assert
    await aborted(cut.signal, t.signal);
    assert.ok(cut.signal.reason instanceof LeaseLostError);
    // The other container with its lease, and the lease of the owner with its reaper.
    await left(scene, 4, t.signal);
    const { State } = await other.container.inspect();
    assert.equal(State?.Running, true);
    assert.equal(other.signal.aborted, false);
    assert.equal(mine.signal.aborted, false);
  });

  test(
    'whose lease somebody removes ends with LeaseLostError, also when the end of the lease does not reach the process',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path);
      await using docker = await Docker.connect({
        clock: globalThis,
        host: relay.host,
      });
      await using mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
      });
      await using leased = await mine.container(SLEEP);
      await leased.container.start();
      const { HostConfig } = await leased.container.inspect();
      relay.keepBack(EXEC_START);

      // Act
      await removeOutside(
        scene.docker,
        HostConfig?.PidMode?.replace('container:', ''),
      );

      // Assert
      await aborted(leased.signal, t.signal);
      assert.ok(leased.signal.reason instanceof LeaseLostError);
      assert.equal(mine.signal.aborted, false);
    },
  );

  test(
    'that exits while the engine does not tell about its lease loses it with the client',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path);
      const docker = await Docker.connect({
        clock: globalThis,
        host: relay.host,
      });
      await using mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
      });
      const leased = await mine.container({ Image: IMAGE, Cmd: ['true'] });
      const { HostConfig } = await leased.container.inspect();
      const lease = HostConfig?.PidMode?.replace('container:', '');
      relay.keepBack(`/containers/${lease}/json`);
      await leased.container.start();
      await relay.seen;

      // Act
      await docker[Symbol.asyncDispose]();

      // Assert
      await aborted(leased.signal, t.signal);
      assert.ok(leased.signal.reason instanceof LeaseLostError);
      await left(scene, 0, t.signal);
    },
  );

  test('whose image is missing rejects with ImageNotFoundError, and leaves no lease of its own', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });

    // Act
    const creating = mine.container({ Image: `missing:${scene.run}` });

    // Assert
    await assert.rejects(creating, ImageNotFoundError);
    await left(scene, 2, t.signal);
  });

  test(
    'whose caller aborts during the create is removed when it comes',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path);
      relay.keepBack('"PidMode":"container:');
      await using docker = await Docker.connect({
        clock: globalThis,
        host: relay.host,
      });
      await using mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
      });
      const controller = new AbortController();
      const reason = new Error('the caller stopped waiting');
      const creating = mine.container(SLEEP, { signal: controller.signal });
      await relay.seen;
      assert.equal((await scene.containers()).length, 4);

      // Act
      controller.abort(reason);

      // Assert
      await assert.rejects(creating, reason);
      relay.pass();
      await left(scene, 2, t.signal);
      assert.equal(mine.signal.aborted, false);
    },
  );

  test('with firstProcess runs its program as process 1, and has no AutoRemove and no lease of its own', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });

    // Act
    await using leased = await mine.container(SLEEP, { firstProcess: true });

    // Assert
    await leased.container.start();
    const { stdout } = await leased.container.exec({
      Cmd: ['cat', '/proc/1/cmdline'],
    });
    assert.deepEqual(stdout.split('\0'), ['sleep', '600', '']);
    const { HostConfig } = await leased.container.inspect();
    assert.equal(HostConfig?.PidMode, '');
    assert.equal(HostConfig?.AutoRemove, false);
    assert.equal((await scene.containers()).length, 3);
  });
});

describe('a container with firstProcess', () => {
  test('ends with LeaseLostError at the disposal of its owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({ ...scene, images: IMAGES });
    const leased = await mine.container(SLEEP, { firstProcess: true });

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    assert.equal(mine.signal.aborted, false);
  });

  test('ends with LeaseLostError when somebody removes the lease of its owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    const leased = await mine.container(SLEEP, { firstProcess: true });
    const { Config } = await leased.container.inspect();

    // Act
    await removeOutside(scene.docker, Config?.Labels?.[OWNER_LABEL]);

    // Assert
    await aborted(leased.signal, t.signal);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
  });

  test('is gone after its own disposal with no loss, also when its owner is disposed later', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({ ...scene, images: IMAGES });
    const leased = await mine.container(SLEEP, { firstProcess: true });
    await leased.container.start();

    // Act
    await leased[Symbol.asyncDispose]();

    // Assert
    assert.equal(
      await scene.docker.containers.find(leased.container.id),
      undefined,
    );
    await mine[Symbol.asyncDispose]();
    assert.equal(leased.signal.aborted, false);
  });
});

describe('an owner', () => {
  test('makes no request before its first call', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);

    // Act
    await using mine = new DockerOwner({ ...scene, images: IMAGES });

    // Assert
    assert.deepEqual(await scene.containers(), []);
    assert.equal(mine.signal.aborted, false);
  });

  test('has one lease for calls that come together, also when the first one aborts', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    const controller = new AbortController();
    const reason = new Error('the caller stopped waiting');
    const first = mine.container(SLEEP, { signal: controller.signal });
    const others = Promise.all([mine.container(SLEEP), mine.container(SLEEP)]);

    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(first, reason);
    const [second, third] = await others;
    const [one, two] = [
      await second.container.inspect(),
      await third.container.inspect(),
    ];
    assert.equal(
      one.Config?.Labels?.[OWNER_LABEL],
      two.Config?.Labels?.[OWNER_LABEL],
    );
    // Two containers with a lease each, and the lease of the owner with its reaper.
    await left(scene, 6, t.signal);
  });

  void test.each([['lease'], ['reaper']] as const, ([part]) =>
    test(`whose ${part} did not start leaves nothing, and starts at the next call`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      const image = `zukhruf-reaper-test:${scene.run}`;
      await using mine = new DockerOwner({
        ...scene,
        images: { ...IMAGES, [part]: image },
      });
      await assert.rejects(mine.container(SLEEP), ImageNotFoundError);
      await left(scene, 0, t.signal);
      await using cleanup = new AsyncDisposableStack();
      await scene.docker.images.tag(IMAGES[part], image);
      cleanup.defer(() => scene.docker.images.remove(image, { force: true }));

      // Act
      await using leased = await mine.container(SLEEP);

      // Assert
      const { State } = await leased.container.inspect();
      assert.equal(State?.Status, 'created');
      assert.equal(mine.signal.aborted, false);
    }),
  );

  test('that is disposed ends its running container, and a later call rejects', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({ ...scene, images: IMAGES });
    const leased = await mine.container(SLEEP);
    await leased.container.start();

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(mine.container(SLEEP), /The owner is disposed/);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    assert.equal(mine.signal.aborted, false);
    await left(scene, 0, t.signal);
    await mine[Symbol.asyncDispose]();
  });

  test(
    'that is disposed while its lease starts rejects the call, and leaves nothing',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path);
      relay.keepBack(scene.run);
      await using docker = await Docker.connect({
        clock: globalThis,
        host: relay.host,
      });
      const mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
      });
      const creating = mine.container(SLEEP);
      const rejected = assert.rejects(creating, /The owner is disposed/);
      await relay.seen;
      assert.equal((await scene.containers()).length, 1);

      // Act
      await mine[Symbol.asyncDispose]();

      // Assert
      await rejected;
      relay.pass();
      await left(scene, 0, t.signal);
    },
  );

  test('whose client is disposed loses its lease and its containers', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    const mine = new DockerOwner({
      docker,
      images: IMAGES,
      labels: scene.labels,
    });
    const leased = await mine.container(SLEEP);
    await leased.container.start();

    // Act
    await docker[Symbol.asyncDispose]();

    // Assert
    await aborted(mine.signal, t.signal);
    await aborted(leased.signal, t.signal);
    assert.ok(mine.signal.reason instanceof LeaseLostError);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    await left(scene, 0, t.signal);
  });

  test(
    'whose connections are cut loses its lease and its containers',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path);
      await using docker = await Docker.connect({
        clock: globalThis,
        host: relay.host,
      });
      const mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
      });
      const leased = await mine.container(SLEEP);
      await leased.container.start();

      // Act
      relay.cut();

      // Assert
      await aborted(mine.signal, t.signal);
      await aborted(leased.signal, t.signal);
      assert.ok(mine.signal.reason instanceof LeaseLostError);
      assert.ok(leased.signal.reason instanceof LeaseLostError);
      await left(scene, 0, t.signal);
    },
  );

  test('whose lease somebody removes ends its containers, and each call rejects with LeaseLostError', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    const leased = await mine.container(SLEEP);
    await leased.container.start();
    const { Config } = await leased.container.inspect();

    // Act
    await removeOutside(scene.docker, Config?.Labels?.[OWNER_LABEL]);

    // Assert
    await aborted(mine.signal, t.signal);
    await aborted(leased.signal, t.signal);
    assert.ok(mine.signal.reason instanceof LeaseLostError);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    await assert.rejects(mine.container(SLEEP), mine.signal.reason);
    await left(scene, 0, t.signal);
  });
});

describe('the reaper of an owner', () => {
  void test.each(
    [
      ['a SIGKILL of the process', 'SIGKILL'],
      ['the disposal in a process that lives on', 'SIGUSR2'],
    ] as const,
    ([end, signal]) =>
      test(`removes what has the labels after ${end}, then itself, and leaves the volume of another owner`, async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        await using other = new DockerOwner({ ...scene, images: IMAGES });
        const kept = await scene.docker.volumes.create({
          Labels: await other.labels(),
        });
        await using child = await owner(
          `process.on('SIGUSR2', () => owner[Symbol.asyncDispose]());
           ${CREATE_EACH_KIND} console.log('created'); ${STAY}`,
          scene,
          t.signal,
        );
        await child.lines()[Symbol.asyncIterator]().next();
        assert.equal((await scene.objects()).length, 4);

        // Act
        child.signal(signal);

        // Assert
        await objectsLeft(scene, [kept.name], t.signal);
        // The lease of the other owner, and its reaper.
        await left(scene, 2, t.signal);
        child.signal('SIGKILL');
        assert.equal((await child.ended).signal, 'SIGKILL');
      }),
  );

  test('answers before the labels are given', { skip }, async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using scratch = await new TemporaryFiles().directory(
      'docker-reaper-',
    );
    await using relay = await relayTo(scene.docker.host, scratch.path);
    relay.keepBack(REAPER_ATTACH, 'output');
    await using docker = await Docker.connect({
      clock: globalThis,
      host: relay.host,
    });
    await using mine = new DockerOwner({
      docker,
      images: IMAGES,
      labels: scene.labels,
    });
    let given = false;

    // Act
    const labels = mine.labels().finally(() => (given = true));
    await relay.seen;

    // Assert
    assert.equal(given, false);
    relay.pass();
    const { [OWNER_LABEL]: lease = '', ...rest } = await labels;
    assert.deepEqual(rest, scene.labels);
    const { State } = (await scene.docker.containers.inspect(lease)) ?? {};
    assert.equal(State?.Running, true);
  });

  void test.each(
    [
      [
        'reaches another engine',
        (host: string) => [`${new URL(host).pathname}:/var/run/docker.sock`],
        /^\/var\/run\/docker\.sock: the socket reaches an engine that does not run this reaper$/m,
      ],
      [
        'is missing',
        () => [],
        /^\/var\/run\/docker\.sock: .*bind source path does not exist/m,
      ],
    ] as const,
    ([state, binds, result]) =>
      test(
        `whose socket ${state} is gone, and the call names each socket with its result`,
        { skip: skipOwnEngine },
        async (t) => {
          // Arrange
          await using scene = await engine(t.signal);
          await using scratch = await new TemporaryFiles().directory(
            'docker-reaper-',
          );
          const directory = join(scratch.path, 'engine');
          // The path of the client is not a path of this engine.
          await using own = await engineOfItsOwn(
            scene,
            {
              directory,
              mountedAt: '/engine',
              binds: binds(scene.docker.host),
            },
            t.signal,
          );
          await using mine = new DockerOwner({ ...own, images: IMAGES });

          // Act
          const labels = mine.labels();

          // Assert
          await assert.rejects(labels, (error) => {
            assert.ok(Error.isError(error));
            assert.match(error.message, result);
            assert.ok(error.message.includes(`\n${directory}/docker.sock: `));
            return true;
          });
          await left(own, 0, t.signal);
        },
      ),
  );

  test('removes a volume that somebody else used at the event of its release', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({ ...scene, images: IMAGES });
    const Labels = await mine.labels();
    const volume = await scene.docker.volumes.create({ Labels });
    const user = await scene.docker.containers.create({
      ...SLEEP,
      Labels: scene.labels,
      HostConfig: {
        Mounts: [{ Type: 'volume', Source: volume.name, Target: '/data' }],
      },
    });
    const [reaper] = await scene.docker.containers.list({
      filters: { label: [`${REAPER_LABEL}=${Labels[OWNER_LABEL]}`] },
    });
    const container = await scene.docker.containers.find(reaper?.Id ?? '');
    assert.ok(container);

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    const turns: string[] = [];
    for await (const { data } of container.followLogs({ signal: t.signal }))
      for (const line of data.toString().split('\n'))
        if (/ left, again /.test(line) && turns.push(line) === 1)
          await user.remove();
    assert.match(turns.at(-1) ?? '', /again at the event: /);
    await objectsLeft(scene, [], t.signal);
    await left(scene, 0, t.signal);
  });

  test(
    'tries again only after its pauses while a volume stays in use and other containers go',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using own = await engineOfItsOwn(
        scene,
        { directory: join(scratch.path, 'engine') },
        t.signal,
      );
      const mine = new DockerOwner({ ...own, images: IMAGES });
      const Labels = await mine.labels();
      const { volume } = await volumeInUse(own.docker, Labels, scene.labels);
      const reaper = await findReaper(own.docker, Labels);
      await using others = traffic(own.docker, scene.labels);

      // Act
      await mine[Symbol.asyncDispose]();

      // Assert
      const before = others.gone();
      const turns: string[] = [];
      for await (const line of readTurns(reaper, t.signal))
        if (turns.push(line) === 4) break;
      assert.deepEqual(
        turns,
        [1, 2, 4, 8].map(
          (pause) => `volume/${volume.name} left, again in ${pause} s`,
        ),
      );
      assert.ok(others.gone() - before > turns.length);
    },
  );

  test(
    'removes a volume at the event of its last user while other containers go',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using own = await engineOfItsOwn(
        scene,
        { directory: join(scratch.path, 'engine') },
        t.signal,
      );
      const mine = new DockerOwner({ ...own, images: IMAGES });
      const Labels = await mine.labels();
      const { volume, user } = await volumeInUse(
        own.docker,
        Labels,
        scene.labels,
      );
      const reaper = await findReaper(own.docker, Labels);
      await using _others = traffic(own.docker, scene.labels);
      await mine[Symbol.asyncDispose]();
      const turns: string[] = [];

      // Act
      for await (const line of readTurns(reaper, t.signal))
        if (turns.push(line) === 1) await user.remove();

      // Assert
      assert.equal(
        turns.at(-1),
        `volume/${volume.name} left, again at the event: destroy ${user.id}`,
      );
      assert.equal(await own.docker.volumes.find(volume.name), undefined);
    },
  );

  test('does its work beside another reaper of its owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({ ...scene, images: IMAGES });
    const Labels = await mine.labels();
    await scene.docker.volumes.create({ Labels });
    const first = await findReaper(scene.docker, Labels);
    const { Config, HostConfig } = await first.inspect();
    const program = await first.exec(
      { Cmd: ['cat', '/reaper.sh'] },
      { signal: t.signal },
    );
    const second = await scene.docker.containers.create({
      Image: IMAGES.reaper,
      Entrypoint: ['sh'],
      Cmd: ['/reaper.sh'],
      Env: [`OWNER=${Labels[OWNER_LABEL]}`],
      Labels: Config?.Labels ?? {},
      HostConfig: { Mounts: HostConfig?.Mounts ?? [] },
    });
    await second.writeFiles([{ path: '/reaper.sh', data: program.output }]);
    await second.start();
    for await (const { data } of second.followLogs({ signal: t.signal })) {
      assert.equal(data.toString(), 'ready\n');
      break;
    }
    await first.remove({ force: true });

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    await objectsLeft(scene, [], t.signal);
    await left(scene, 0, t.signal);
  });

  test(
    'removes the rest while the removals of a container and of a volume never get an answer',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      // This engine has no socket at the usual path, so the reaper gets the relay too.
      await using relay = await relayTo(own.docker.host, directory);
      await using docker = await Docker.connect({
        clock: globalThis,
        host: relay.host,
      });
      const mine = new DockerOwner({ docker, images: IMAGES });
      const Labels = await mine.labels();
      const reaper = await findReaper(own.docker, Labels);
      const container = await own.docker.containers.create({
        Image: IMAGE,
        Labels,
      });
      await container.commit();
      await own.docker.networks.create({ Name: 'reaper-network', Labels });
      const silent = await own.docker.volumes.create({ Labels });
      const { user } = await volumeInUse(own.docker, Labels, scene.labels);
      const filters = {
        label: [`${OWNER_LABEL}=${Labels[OWNER_LABEL]}`],
      };
      const objects = async () => [
        ...(await own.docker.volumes.list({ filters })),
        ...(await own.docker.networks.list({ filters })),
        ...(await own.docker.images.list({ filters })),
      ];
      assert.equal((await objects()).length, 4);
      relay.keepBack(`/containers/${container.id}?`);
      relay.keepBack(`/volumes/${silent.name}`);

      // Act
      await mine[Symbol.asyncDispose]();
      await relay.seen;
      for await (const _ of readTurns(reaper, t.signal)) {
        await user.remove();
        break;
      }

      // Assert
      await objectsLeft({ objects }, [], t.signal);
      // The reaper still waits for the two answers.
      await left(own, 1, t.signal);
      assert.equal((await reaper.inspect()).State?.Running, true);
    },
  );

  test(
    'does not keep a process running that disposed nothing, while the engine answers no removal',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path);
      relay.keepBack('DELETE /');

      // Act
      await using child = await owner(
        'await owner.labels();',
        scene,
        t.signal,
        { DOCKER_HOST: relay.host },
      );

      // Assert
      assert.equal((await child.ended).exitCode, 0);
      await left(scene, 0, t.signal);
    },
  );

  test(
    'removes everything when the owner dies while a live-restore engine is down',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using own = await engineOfItsOwn(
        scene,
        { directory: join(scratch.path, 'engine') },
        t.signal,
      );
      await using child = await owner(
        `${CREATE_EACH_KIND}
         const { container } = await owner.container(${JSON.stringify(SLEEP)});
         await container.start(); console.log('started'); ${STAY}`,
        scene,
        t.signal,
        { DOCKER_HOST: own.docker.host },
      );
      await child.lines()[Symbol.asyncIterator]().next();
      const filters = { label: [`${TEST_LABEL}=${scene.run}`] };
      const objects = async () => [
        ...(await own.docker.volumes.list({ filters })),
        ...(await own.docker.networks.list({ filters })),
        ...(await own.docker.images.list({ filters })),
      ];
      assert.equal((await objects()).length, 3);
      assert.equal((await own.containers()).length, 6);

      // Act
      await own.kill();
      child.signal('SIGKILL');
      await child.ended;
      await own.boot();

      // Assert
      await left(own, 0, t.signal);
      assert.deepEqual(await objects(), []);
    },
  );
});
