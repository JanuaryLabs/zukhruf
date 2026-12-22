import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type Socket, connect as connectSocket, createServer } from 'node:net';
import { join } from 'node:path';
import { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  ClientDisposedError,
  Docker,
  ImageNotFoundError,
} from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { DockerLeases, LeaseLostError, NameTakenError } from './index.ts';

const IMAGE = 'busybox:1.37.0';
const TEST_LABEL = 'dev.zukhruf.docker-lease.test';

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

/** One test's client of the shared engine. Its label and its names are its own, and its disposal removes what has the label. */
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
    name: `zukhruf-lease-test-${run}`,
    leases: new DockerLeases({ docker, image: IMAGE, labels }),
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

/** Starts a process that has `leases` and `name`, and runs `body`. */
function owner(
  body: string,
  { name, labels }: { name: string; labels: Record<string, string> },
  signal: AbortSignal,
  environment: Record<string, string> = {},
) {
  const program = `
    import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
    import { DockerLeases } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const docker = await Docker.connect({ clock: globalThis, environment: process.env });
    const leases = new DockerLeases({ docker, image: ${JSON.stringify(IMAGE)}, labels: ${JSON.stringify(labels)} });
    const name = ${JSON.stringify(name)};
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

/** Waits until `count` containers of the test run. */
async function running(
  { containers }: { containers(): Promise<{ State?: string | undefined }[]> },
  count: number,
  signal: AbortSignal,
) {
  for (;;) {
    signal.throwIfAborted();
    const list = await containers();
    if (list.filter(({ State }) => State === 'running').length === count)
      return;
  }
}

/** Waits until the test has no other containers than `ids`. */
async function left(
  { containers }: { containers(): Promise<{ Id: string }[]> },
  ids: readonly string[],
  signal: AbortSignal,
) {
  while ((await containers()).some(({ Id }) => !ids.includes(Id)))
    signal.throwIfAborted();
  assert.deepEqual(
    (await containers()).map(({ Id }) => Id),
    ids,
  );
}

const START = /^POST \S*\/containers\/\w+\/start/;

/** The request that a call sends once it waits for the end of an owner. */
const WAITS = /^POST \S*\/wait\?condition=not-running/;

/**
 * A relay to the engine's Unix socket. `seen` gives the first request that
 * `pattern` matches: once the engine has it, or while the relay keeps back
 * that request, its answer, or the output that follows its answer, until
 * `pass()`.
 */
async function relayTo(
  engineHost: string,
  directory: string,
  pattern: RegExp,
  { hold }: { hold?: 'request' | 'answer' | 'output' } = {},
) {
  const seen = Promise.withResolvers<string>();
  const passed = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const sockets = new Set<Socket>();
  const silenced = new AbortController();
  const server = createServer((client) => {
    const target = connectSocket(new URL(engineHost).pathname);
    for (const socket of [client, target]) {
      sockets.add(socket);
      socket.on('error', () => {
        client.destroy();
        target.destroy();
      });
    }
    let matched: string | undefined;
    let answers = 0;
    let starts = false;
    target.on('data', (chunk: Buffer) => {
      if (silenced.signal.aborted) return;
      const passes =
        matched === undefined ||
        (hold !== 'answer' && hold !== 'output') ||
        (hold === 'output' && ++answers === 1);
      if (passes || matched === undefined) {
        client.write(chunk, () => {
          if (starts) started.resolve();
        });
        return;
      }
      seen.resolve(matched);
      void passed.promise.then(() => client.write(chunk));
    });
    target.on('end', () => client.end());
    client.on('data', (chunk: Buffer) => {
      if (silenced.signal.aborted) return;
      const request = chunk.toString('latin1').split('\r\n', 1)[0] ?? '';
      starts ||= START.test(request);
      if (matched !== undefined || !pattern.test(request)) {
        target.write(chunk);
        return;
      }
      matched = request;
      if (hold === 'request') {
        seen.resolve(request);
        void passed.promise.then(() => target.write(chunk));
      } else
        target.write(chunk, () => {
          if (hold === undefined) seen.resolve(request);
        });
    });
    client.on('end', () => target.end());
  });
  const path = join(directory, 'engine.sock');
  server.listen(path);
  await once(server, 'listening');
  return {
    host: `unix://${path}`,
    seen: seen.promise,
    /** Settles when the client has the answer of a start. */
    started: started.promise,
    pass: () => passed.resolve(),
    /** From now on, no byte passes, and no connection ends: an engine that stopped answering. */
    silence: () => silenced.abort(),
    async [Symbol.asyncDispose]() {
      passed.resolve();
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}

/** The leases of a client that reaches the engine through a relay. */
async function through(
  relay: { host: string },
  { labels }: { labels: Record<string, string> },
) {
  const docker = await Docker.connect({
    clock: globalThis,
    host: relay.host,
  });
  return {
    leases: new DockerLeases({ docker, image: IMAGE, labels }),
    [Symbol.asyncDispose]: () => docker[Symbol.asyncDispose](),
  };
}

const CREATE = /^POST \S*\/containers\/create/;
const ATTACH = /^POST \S*\/attach/;
const startedContainer = (request: string) =>
  /\/containers\/(\w+)\//.exec(request)?.[1] ?? '';

describe('the end of an owner', () => {
  test('a SIGKILL of the owner leaves neither its lease nor its named lease, and the name is free', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using child = await owner(
      `await leases.hold(); await leases.acquire(name); console.log('held');
       await new Promise((resolve) => process.stdin.resume().on('end', resolve));`,
      scene,
      t.signal,
    );
    await child.lines()[Symbol.asyncIterator]().next();
    assert.equal((await scene.containers()).length, 2);

    // Act
    child.signal('SIGKILL');
    await child.ended;
    await left(scene, [], t.signal);

    // Assert
    assert.equal(await scene.docker.containers.find(scene.name), undefined);
    await using next = await scene.leases.tryAcquire(scene.name, {
      signal: t.signal,
    });
    assert.ok(next);
  });

  test('a waiter gets the name after a SIGKILL of the owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using child = await owner(
      `await leases.acquire(name); console.log('held');
       await new Promise((resolve) => process.stdin.resume().on('end', resolve));`,
      scene,
      t.signal,
    );
    await child.lines()[Symbol.asyncIterator]().next();
    const waiting = scene.leases.acquire(scene.name, { signal: t.signal });
    await running(scene, 2, t.signal);

    // Act
    child.signal('SIGKILL');
    await using lease = await waiting;

    // Assert
    const named = await scene.docker.containers.find(scene.name);
    assert.equal(named?.id, lease.id);
    assert.equal(lease.signal.aborted, false);
  });

  test(
    'a SIGKILL between the create and the start leaves the name free, and a container with the labels',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        START,
        { hold: 'request' },
      );
      await using child = await owner(
        'await leases.acquire(name);',
        scene,
        t.signal,
        { DOCKER_HOST: relay.host },
      );
      const container = startedContainer(await relay.seen);

      // Act
      child.signal('SIGKILL');
      await child.ended;
      await using lease = await scene.leases.tryAcquire(scene.name, {
        signal: t.signal,
      });

      // Assert
      assert.ok(lease);
      const left = (await scene.containers()).find(({ Id }) => Id !== lease.id);
      assert.equal(left?.Id, container);
      assert.equal(left?.State, 'created');
    },
  );

  test('a process that holds a lease and does not dispose it exits by itself, and leaves nothing', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);

    // Act
    await using child = await owner(
      'console.log((await leases.hold()).id);',
      scene,
      t.signal,
    );
    const id = (await child.lines()[Symbol.asyncIterator]().next()).value;
    const end = await child.ended;

    // Assert
    assert.equal(end.exitCode, 0);
    assert.equal(typeof id, 'string');
    await left(scene, [], t.signal);
  });
});

describe('a name', () => {
  test('is with one of five rivals at a time', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    let inside = 0;
    let most = 0;
    const rival = async () => {
      for (let turn = 0; turn < 3; turn++) {
        await using _lease = await scene.leases.acquire(scene.name, {
          signal: t.signal,
        });
        inside += 1;
        most = Math.max(most, inside);
        await scene.docker.info();
        inside -= 1;
      }
    };

    // Act
    await Promise.all(Array.from({ length: 5 }, rival));

    // Assert
    assert.equal(most, 1);
    assert.deepEqual(await scene.containers(), []);
  });

  test('of a container that is no lease rejects each call with NameTakenError, and the container stays', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const stranger = await scene.docker.containers.create(
      { Image: IMAGE, Cmd: ['true'], Labels: scene.labels },
      { name: scene.name },
    );
    const { signal } = t;

    // Act
    const calls = await Promise.allSettled([
      scene.leases.acquire(scene.name, { signal }),
      scene.leases.tryAcquire(scene.name, { signal }),
      scene.leases.released(scene.name, { signal }),
    ]);

    // Assert
    for (const call of calls) {
      assert.ok(call.status === 'rejected');
      assert.ok(call.reason instanceof NameTakenError);
      assert.equal(call.reason.takenName, scene.name);
      assert.equal(call.reason.container, stranger.id);
    }
    await left(scene, [stranger.id], t.signal);
  });

  test('that another lease has gives tryAcquire undefined, and starts no container', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using lease = await scene.leases.acquire(scene.name);
    const since = await scene.docker.watch({
      filters: { label: [`${TEST_LABEL}=${scene.run}`], event: ['create'] },
    });
    let created = 0;
    since.on('data', () => (created += 1));

    // Act
    const second = await scene.leases.tryAcquire(scene.name);

    // Assert
    since.destroy();
    assert.equal(second, undefined);
    assert.equal(created, 0);
    assert.deepEqual(
      (await scene.containers()).map(({ Id }) => Id),
      [lease.id],
    );
  });

  test('goes to one of two tryAcquire calls, and the other leaves no container', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);

    // Act
    const taken = await Promise.all([
      scene.leases.tryAcquire(scene.name),
      scene.leases.tryAcquire(scene.name),
    ]);

    // Assert
    const [winner, ...others] = taken.filter((lease) => lease !== undefined);
    assert.ok(winner);
    assert.deepEqual(others, []);
    assert.deepEqual(
      (await scene.containers()).map(({ Id }) => Id),
      [winner.id],
    );
  });

  test(
    'is released at the end of its lease, and at once when nobody has it',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path, WAITS);
      await using other = await through(relay, scene);
      const lease = await scene.leases.acquire(scene.name);
      let released = false;
      const waiting = other.leases
        .released(scene.name, { signal: t.signal })
        .then(() => (released = true));
      await relay.seen;
      const early = released;

      // Act
      await lease[Symbol.asyncDispose]();
      await waiting;
      await other.leases.released(scene.name, { signal: t.signal });

      // Assert
      assert.equal(early, false);
      assert.deepEqual(await scene.containers(), []);
    },
  );

  test('that is the start of the id of another lease is free', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using other = await scene.leases.hold();
    const name = other.id.slice(0, 12);

    // Act
    await scene.leases.released(name, { signal: t.signal });
    await using lease = await scene.leases.tryAcquire(name);

    // Assert
    assert.ok(lease);
    assert.equal(other.signal.aborted, false);
  });

  test('of an ended lease that the engine did not remove is free for the next owner', async (t) => {
    // Arrange: AutoRemove failed, which no call of the package makes happen,
    // so the test makes the container that it leaves.
    await using scene = await engine(t.signal);
    const ended = await scene.docker.containers.create(
      {
        Image: IMAGE,
        Cmd: ['true'],
        Labels: { ...scene.labels, 'dev.zukhruf.docker-lease': '' },
      },
      { name: scene.name },
    );
    await ended.start();
    await ended.wait();

    // Act
    await using lease = await scene.leases.acquire(scene.name, {
      signal: t.signal,
    });

    // Assert
    assert.deepEqual(
      (await scene.containers()).map(({ Id }) => Id),
      [lease.id],
    );
  });
});

describe('a lease', () => {
  void test.each(
    [
      [
        'its container is removed',
        async (docker: Docker, id: string) =>
          (await docker.containers.find(id))?.remove({ force: true }),
      ],
      [
        'the engine stops its container',
        async (docker: Docker, id: string) =>
          (await docker.containers.find(id))?.stop(),
      ],
    ] as const,
    ([how, end]) =>
      test(`aborts its signal with LeaseLostError when ${how}, and the name is free`, async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        const lease = await scene.leases.acquire(scene.name);
        assert.equal(lease.signal.aborted, false);

        // Act
        await end(scene.docker, lease.id);
        if (!lease.signal.aborted)
          await once(lease.signal, 'abort', { signal: t.signal });

        // Assert
        assert.ok(lease.signal.reason instanceof LeaseLostError);
        assert.equal(lease.signal.reason.subject, scene.name);
        await using next = await scene.leases.acquire(scene.name, {
          signal: t.signal,
        });
        assert.notEqual(next.id, lease.id);
      }),
  );

  test('ends with the client of its engine', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    const lease = await new DockerLeases({
      docker,
      image: IMAGE,
      labels: scene.labels,
    }).hold();
    const container = await scene.docker.containers.find(lease.id);
    const removed = container?.wait({ condition: 'removed', signal: t.signal });

    // Act
    await docker[Symbol.asyncDispose]();
    await removed;

    // Assert
    assert.ok(lease.signal.reason instanceof LeaseLostError);
    assert.deepEqual(await scene.containers(), []);
  });

  test('is gone after its disposal with no loss, and a second disposal spares the next owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const lease = await scene.leases.acquire(scene.name);

    // Act
    await lease[Symbol.asyncDispose]();
    const left = await scene.containers();
    await using next = await scene.leases.acquire(scene.name);
    await lease[Symbol.asyncDispose]();

    // Assert
    assert.deepEqual(left, []);
    assert.equal(lease.signal.aborted, false);
    assert.equal(next.signal.aborted, false);
    assert.equal((await scene.docker.containers.find(scene.name))?.id, next.id);
  });

  test('stops at once, also with a stop that gives it 10 minutes', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const lease = await scene.leases.hold();
    const container = await scene.docker.containers.find(lease.id);
    assert.ok(container);

    // Act
    await container.stop({ t: 600, signal: t.signal });
    await left(scene, [], t.signal);

    // Assert
    assert.ok(lease.signal.reason instanceof LeaseLostError);
  });

  test('writes a byte to its owner about every 15 seconds', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using lease = await scene.leases.hold();
    const container = await scene.docker.containers.find(lease.id);
    assert.ok(container);

    // Act
    const times: number[] = [];
    const output = await container.attach({ signal: t.signal });
    for await (const { data } of output) {
      assert.equal(data.length, 1);
      times.push(performance.now());
      if (times.length === 2) break;
    }

    // Assert: a loaded machine makes a byte late, never 5 s early.
    const [first = 0, second = 0] = times;
    assert.ok(second - first > 10_000, `${second - first} ms`);
    assert.equal(lease.signal.aborted, false);
  });

  test('of an image with a volume leaves no volume', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const image = `zukhruf-lease-test:${scene.run}`;
    await scene.docker.images.build(
      {
        files: [{ path: 'Dockerfile', data: `FROM ${IMAGE}\nVOLUME /data\n` }],
      },
      { t: image, labels: scene.labels, signal: t.signal },
    );
    try {
      const lease = await new DockerLeases({
        docker: scene.docker,
        image,
        labels: scene.labels,
      }).hold();
      const inspected = await scene.docker.containers.inspect(lease.id);
      const volume = inspected?.Mounts?.[0]?.Name;
      assert.ok(volume);

      // Act
      await lease[Symbol.asyncDispose]();

      // Assert
      assert.equal(await scene.docker.volumes.find(volume), undefined);
    } finally {
      await scene.docker.images.remove(image, { force: true });
    }
  });
});

describe('a call that waits', () => {
  test(
    'starts again when its container is removed before the start',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        START,
        { hold: 'request' },
      );
      await using slow = await through(relay, scene);
      const holding = slow.leases.hold({ signal: t.signal });
      const first = startedContainer(await relay.seen);

      // Act
      await (await scene.docker.containers.find(first))?.remove();
      relay.pass();
      await using lease = await holding;

      // Assert
      assert.notEqual(lease.id, first);
      assert.deepEqual(
        (await scene.containers()).map(({ Id }) => Id),
        [lease.id],
      );
    },
  );

  test(
    'gets the name also when its own container is removed while it waits',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path, WAITS);
      await using other = await through(relay, scene);
      const lease = await scene.leases.acquire(scene.name);
      const waiting = other.leases.acquire(scene.name, { signal: t.signal });
      await relay.seen;
      for (const { Id } of await scene.containers())
        if (Id !== lease.id)
          await (
            await scene.docker.containers.find(Id)
          )?.remove({ force: true });

      // Act
      await lease[Symbol.asyncDispose]();
      await using next = await waiting;

      // Assert
      assert.equal(next.signal.aborted, false);
      assert.equal(
        (await scene.docker.containers.find(scene.name))?.id,
        next.id,
      );
    },
  );

  void test.each(['acquire', 'released'] as const, (call) =>
    test(
      `${call}() keeps its process running until it settles`,
      { skip },
      async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        await using scratch = await new TemporaryFiles().directory(
          'docker-lease-',
        );
        await using relay = await relayTo(
          scene.docker.host,
          scratch.path,
          WAITS,
        );
        const lease = await scene.leases.acquire(scene.name);
        await using child = await owner(
          `await leases.${call}(name); console.log('settled');`,
          scene,
          t.signal,
          { DOCKER_HOST: relay.host },
        );
        await relay.seen;

        // Act
        await lease[Symbol.asyncDispose]();
        const settled = await child.lines()[Symbol.asyncIterator]().next();

        // Assert
        assert.equal(settled.value, 'settled');
      },
    ),
  );

  void test.each(['acquire', 'released'] as const, (call) =>
    test(
      `${call}() ends at the abort of its signal with the reason, and leaves no container`,
      { skip },
      async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        await using scratch = await new TemporaryFiles().directory(
          'docker-lease-',
        );
        await using relay = await relayTo(
          scene.docker.host,
          scratch.path,
          WAITS,
        );
        await using other = await through(relay, scene);
        await using lease = await scene.leases.acquire(scene.name);
        const controller = new AbortController();
        const reason = new Error('the caller stopped waiting');
        const waiting = other.leases[call](scene.name, {
          signal: controller.signal,
        });
        await relay.seen;

        // Act
        controller.abort(reason);

        // Assert
        await assert.rejects(waiting, reason);
        await left(scene, [lease.id], t.signal);
        assert.equal(lease.signal.aborted, false);
      },
    ),
  );

  test(
    'acquire() on an engine that stopped answering ends at the abort of its signal, with the reason',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using lease = await scene.leases.acquire(scene.name);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      {
        await using relay = await relayTo(
          scene.docker.host,
          scratch.path,
          WAITS,
        );
        const { leases } = await through(relay, scene);
        const controller = new AbortController();
        const reason = new Error('the caller stopped waiting');
        const waiting = leases.acquire(scene.name, {
          signal: controller.signal,
        });
        await relay.seen;
        relay.silence();

        // Act
        controller.abort(reason);

        // Assert
        await assert.rejects(waiting, reason);
      }
      await left(scene, [lease.id], t.signal);
      assert.equal(lease.signal.aborted, false);
    },
  );

  test(
    'acquire() whose client is disposed while it waits rejects with ClientDisposedError',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using lease = await scene.leases.acquire(scene.name);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path, WAITS);
      const other = await through(relay, scene);
      const waiting = other.leases.acquire(scene.name, { signal: t.signal });
      const rejected = assert.rejects(waiting, ClientDisposedError);
      await relay.seen;

      // Act
      await other[Symbol.asyncDispose]();

      // Assert
      await rejected;
      await left(scene, [lease.id], t.signal);
      assert.equal(lease.signal.aborted, false);
    },
  );

  void test.each(
    [
      ['hold', 'create', CREATE, 'answer'],
      ['hold', 'attach', ATTACH, 'request'],
      ['hold', 'start', START, 'request'],
      ['hold', 'first byte', ATTACH, 'output'],
      ['tryAcquire', 'start', START, 'request'],
    ] as const,
    ([call, step, request, hold]) =>
      test(
        `${call}() whose ${step} the engine does not answer ends at the abort of its signal, and leaves no container`,
        { skip },
        async (t) => {
          // Arrange
          await using scene = await engine(t.signal);
          await using scratch = await new TemporaryFiles().directory(
            'docker-lease-',
          );
          await using relay = await relayTo(
            scene.docker.host,
            scratch.path,
            request,
            { hold },
          );
          await using slow = await through(relay, scene);
          const controller = new AbortController();
          const reason = new Error('the caller stopped waiting');
          const options = { signal: controller.signal };
          const cut =
            call === 'hold'
              ? slow.leases.hold(options)
              : slow.leases.tryAcquire(scene.name, options);
          await relay.seen;
          if (step === 'first byte') {
            await relay.started;
            // One more answer, so the client has read the answer of the start.
            await scene.docker.info();
          }

          // Act
          controller.abort(reason);

          // Assert
          await assert.rejects(cut, reason);
          relay.pass();
          await left(scene, [], t.signal);
        },
      ),
  );

  void test.each(['hold', 'acquire', 'tryAcquire'] as const, (call) =>
    test(
      `${call}() keeps its process running also between the start and the first byte`,
      { skip },
      async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        await using scratch = await new TemporaryFiles().directory(
          'docker-lease-',
        );
        await using relay = await relayTo(
          scene.docker.host,
          scratch.path,
          ATTACH,
          { hold: 'output' },
        );
        await using child = await owner(
          `await leases.${call}(${call === 'hold' ? '' : 'name'}); console.log('held');`,
          scene,
          t.signal,
          { DOCKER_HOST: relay.host },
        );
        const line = child.lines()[Symbol.asyncIterator]().next();
        await relay.seen;

        // Act: a process that nothing keeps running ends well within a second.
        const early = await Promise.race([
          child.ended.then(() => 'ended'),
          delay(1_000, 'runs'),
        ]);
        relay.pass();

        // Assert
        assert.equal(early, 'runs');
        assert.equal((await line).value, 'held');
      },
    ),
  );

  void test.each(['hold', 'acquire', 'tryAcquire'] as const, (call) =>
    test(`${call}() gives a lease that a later abort of its signal does not end`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      const controller = new AbortController();
      const options = { signal: controller.signal };
      await using lease =
        call === 'hold'
          ? await scene.leases.hold(options)
          : await scene.leases[call](scene.name, options);
      assert.ok(lease);
      const container = await scene.docker.containers.find(lease.id);
      assert.ok(container);

      // Act
      controller.abort();
      const { exitCode } = await container.exec({ Cmd: ['sleep', '1'] });

      // Assert
      assert.equal(exitCode, 0);
      assert.equal(lease.signal.aborted, false);
    }),
  );
});

describe('an image', () => {
  test('that the engine does not have rejects with ImageNotFoundError', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const image = `zukhruf-lease-test:${scene.run}`;
    const leases = new DockerLeases({
      docker: scene.docker,
      image,
      labels: scene.labels,
    });

    // Act
    const holding = leases.hold({ signal: t.signal });

    // Assert
    await assert.rejects(holding, (error: unknown) => {
      assert.ok(error instanceof ImageNotFoundError);
      assert.equal(error.image, image);
      return true;
    });
  });

  void test.each(['sh', 'cat', 'head', 'timeout'] as const, (tool) =>
    test(`with no ${tool} rejects, and leaves no container`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      const image = `zukhruf-lease-test:${scene.run}`;
      await scene.docker.images.build(
        {
          files: [
            {
              path: 'Dockerfile',
              data: `FROM ${IMAGE}\nRUN rm /bin/${tool}\n`,
            },
          ],
        },
        { t: image, labels: scene.labels, signal: t.signal },
      );
      try {
        const leases = new DockerLeases({
          docker: scene.docker,
          image,
          labels: scene.labels,
        });

        // Act
        const holding = leases.hold({ signal: t.signal });

        // Assert
        await assert.rejects(
          holding,
          tool === 'sh'
            ? /"sh"/
            : new RegExp(`${image}" has no \`cat\`, \`head\` or \`timeout\``),
        );
        await left(scene, [], t.signal);
      } finally {
        await scene.docker.images.remove(image, { force: true });
      }
    }),
  );
});
