import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type Socket, connect as connectSocket, createServer } from 'node:net';
import { join } from 'node:path';
import { describe } from 'node:test';

import { Docker, ImageNotFoundError } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { DockerOwner, LeaseLostError } from './index.ts';

const IMAGE = 'busybox:1.37.0';
const IMAGES = { lease: IMAGE, reaper: 'docker:28.5.2-cli' };
const TEST_LABEL = 'dev.zukhruf.docker-reaper.test';
const OWNER_LABEL = 'dev.zukhruf.docker-reaper.owner.v1';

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
  if ((await docker.images.inspect(IMAGE, { signal })) === undefined)
    await docker.images.pull(IMAGE, { signal });
  const run = randomUUID();
  const labels = { [TEST_LABEL]: run };
  const containers = () =>
    docker.containers.list({
      all: true,
      filters: { label: [`${TEST_LABEL}=${run}`] },
    });
  return {
    docker,
    run,
    labels,
    containers,
    async [Symbol.asyncDispose]() {
      for (const { Id } of await containers())
        await (
          await docker.containers.find(Id)
        )?.remove({ force: true, v: true });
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
    { name: 'the owner', env: CHILD_VARIABLES, clock: globalThis },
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
 * `pass()`. `seen` resolves when the engine has sent such an answer.
 */
async function relayTo(engineHost: string, directory: string) {
  const markers = new Set<string>();
  const seen = Promise.withResolvers<void>();
  const passed = Promise.withResolvers<void>();
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const target = connectSocket(new URL(engineHost).pathname);
    for (const socket of [client, target]) {
      sockets.add(socket);
      socket.on('error', () => {
        client.destroy();
        target.destroy();
      });
    }
    let sent = '';
    const isKept = () =>
      markers.values().some((marker) => sent.includes(marker));
    client.on('data', (chunk: Buffer) => {
      sent += chunk.toString('latin1');
      target.write(chunk);
    });
    target.on('data', (chunk: Buffer) => {
      if (!isKept()) {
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
    keepBack: (marker: string) => void markers.add(marker),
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

const SLEEP = { Image: IMAGE, Cmd: ['sleep', '600'] };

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
    assert.equal((await scene.containers()).length, 3);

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
    await left(scene, 1, t.signal);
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
    await left(scene, 1, t.signal);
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
      await left(scene, 1, t.signal);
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
    // The other container with its lease, and the lease of the owner.
    await left(scene, 3, t.signal);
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
    await left(scene, 1, t.signal);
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
      assert.equal((await scene.containers()).length, 3);

      // Act
      controller.abort(reason);

      // Assert
      await assert.rejects(creating, reason);
      relay.pass();
      await left(scene, 1, t.signal);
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
    assert.equal((await scene.containers()).length, 2);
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
    // Two containers with a lease each, and the lease of the owner.
    await left(scene, 5, t.signal);
  });

  test('whose lease did not start takes one at the next call', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const image = `zukhruf-reaper-test:${scene.run}`;
    await using mine = new DockerOwner({
      ...scene,
      images: { ...IMAGES, lease: image },
    });
    await assert.rejects(mine.container(SLEEP), ImageNotFoundError);
    await using cleanup = new AsyncDisposableStack();
    await scene.docker.images.tag(IMAGE, image);
    cleanup.defer(() => scene.docker.images.remove(image));

    // Act
    await using leased = await mine.container(SLEEP);

    // Assert
    const { State } = await leased.container.inspect();
    assert.equal(State?.Status, 'created');
  });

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
