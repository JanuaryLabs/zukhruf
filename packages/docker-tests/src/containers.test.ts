import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  BindSourceNotFoundError,
  ContainerNotFoundError,
  ContainerRunningError,
  Docker,
  DockerEngineError,
  ImageNotFoundError,
  NetworkNotFoundError,
} from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';

import {
  IMAGE,
  TEST_LABEL,
  connect,
  containerBody,
  ownerLabels,
} from './testing/engine.ts';
import {
  localEngineSocket,
  skipWithoutLocalEngine,
} from './testing/local-engine.ts';
import { ownImage } from './testing/own-image.ts';
import { ENTRY, lastJson, runScenario } from './testing/scenario.ts';

const engineSocket = localEngineSocket();

describe('answers that are not errors', () => {
  test('start() of a running container and stop() of a stopped one resolve, and remove() of a missing one resolves', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    // Without AutoRemove, which removes the container at the first stop.
    await using container = await docker.containers.create(
      await containerBody(t.signal, { HostConfig: { AutoRemove: false } }),
    );
    await container.start();

    // Act
    await container.start();
    await container.stop({ t: 0 });
    await container.stop({ t: 0 });
    await container.remove();
    await container.remove();

    // Assert
    assert.equal(await docker.containers.find(container.id), undefined);
  });

  test('three concurrent force removals of one running container all resolve', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

    // Act
    const removals = await Promise.allSettled([
      container.remove({ force: true, v: true }),
      container.remove({ force: true, v: true }),
      container.remove({ force: true, v: true }),
    ]);

    // Assert
    assert.deepEqual(
      removals.map((removal) => removal.status),
      ['fulfilled', 'fulfilled', 'fulfilled'],
      JSON.stringify(removals),
    );
    assert.equal(await docker.containers.find(container.id), undefined);
  });
});

describe('containers.createOrGet()', () => {
  test('eight concurrent calls with one name create one container, and each call gives its ID', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const name = randomUUID();
    const body = await containerBody(t.signal, {
      Labels: { [TEST_LABEL]: name },
    });
    try {
      // Act
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          docker.containers.createOrGet(body, {
            name,
            signal: t.signal,
          }),
        ),
      );

      // Assert
      assert.equal(results.filter((result) => result.created).length, 1);
      assert.equal(
        new Set(results.map((result) => result.container.id)).size,
        1,
      );
      const listed = await docker.containers.list({
        all: true,
        filters: { label: [`${TEST_LABEL}=${name}`] },
      });
      assert.equal(listed.length, 1);
    } finally {
      await (await docker.containers.find(name))?.remove({ force: true });
    }
  });
});

describe('a create that the engine refuses', () => {
  test('an image that is not on the engine is an ImageNotFoundError with the image', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const image = `zukhruf-missing-${randomUUID()}:1`;

    // Act
    const creating = docker.containers.create({ Image: image });

    // Assert
    await assert.rejects(creating, (error: unknown) => {
      assert.ok(error instanceof ImageNotFoundError);
      assert.equal(error.image, image);
      assert.equal(error.status, 404);
      return true;
    });
  });

  test('a bind mount whose source does not exist is a BindSourceNotFoundError with the path, also when it has a line break', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const source = `/zukhruf-missing-${randomUUID()}\nsecond line`;

    // Act
    const creating = docker.containers.create({
      Image: IMAGE,
      HostConfig: {
        Mounts: [{ Type: 'bind', Source: source, Target: '/x' }],
      },
    });

    // Assert
    await assert.rejects(creating, (error: unknown) => {
      assert.ok(error instanceof BindSourceNotFoundError);
      assert.equal(error.source, source);
      return true;
    });
  });

  test('start() of a container on a network that does not exist is a NetworkNotFoundError with the network', async (t) => {
    // Arrange: the engine creates the container (201) and refuses the start.
    await using docker = await connect(t.signal);
    const network = `zukhruf-missing-${randomUUID()}`;
    // Without AutoRemove, which removes the container when its start fails.
    await using container = await docker.containers.create({
      Image: IMAGE,
      Labels: await ownerLabels(t.signal),
      HostConfig: { NetworkMode: network },
    });

    // Act
    const starting = container.start();

    // Assert
    await assert.rejects(starting, (error: unknown) => {
      assert.ok(error instanceof NetworkNotFoundError);
      assert.ok(!(error instanceof ContainerNotFoundError));
      assert.equal(error.network, network);
      return true;
    });
  });

  test(
    'two creates that get 404 while the pull of another caller lands both give a container',
    { skip: skipWithoutLocalEngine(engineSocket) },
    async (t) => {
      // Arrange
      await using scratch = await new TemporaryFiles().directory('docker-');
      await using direct = await connect(t.signal);
      const image = `zukhruf-pulled-${randomUUID()}:1`;
      const body = await containerBody(t.signal, { Image: image });
      // A proxy in front of the engine holds each 404 of a create until the
      // other caller's image lands, here by a build.
      let landed: Promise<void> | undefined;
      let held = 0;
      const proxy = createServer((client) => {
        const engine = createConnection(String(engineSocket));
        let creating = false;
        client.on('data', (chunk: Buffer) => {
          const line = /^[A-Z]+ (\S+) HTTP/.exec(chunk.toString('latin1'));
          if (line) creating = line[1]?.includes('/containers/create') ?? false;
          engine.write(chunk);
        });
        engine.on('data', (chunk: Buffer) => {
          if (!(
            creating && chunk.toString('latin1').startsWith('HTTP/1.1 404')
          )) {
            client.write(chunk);
            return;
          }
          engine.pause();
          held += 1;
          landed ??= ownImage(direct, image, { signal: t.signal });
          void landed.then(() => {
            client.write(chunk);
            engine.resume();
          });
        });
        client.on('close', () => {
          engine.destroy();
        });
        engine.on('close', () => {
          client.destroy();
        });
        client.on('error', () => undefined);
        engine.on('error', () => undefined);
      });
      const socketPath = join(scratch.path, 'proxy.sock');
      proxy.listen(socketPath);
      await once(proxy, 'listening');
      try {
        await using docker = await Docker.connect({
          clock: globalThis,
          host: `unix://${socketPath}`,
        });

        // Act
        const created = await Promise.all([
          docker.containers.create(body),
          docker.containers.create(body),
        ]);

        // Assert
        assert.ok(held > 0);
        const images = await Promise.all(
          created.map(
            async (container) => (await container.inspect()).Config?.Image,
          ),
        );
        await Promise.all(created.map((container) => container.remove()));
        assert.deepEqual(images, [image, image]);
      } finally {
        proxy.close();
        await direct.images.remove(image, { force: true });
      }
    },
  );
});

describe('containers.run()', () => {
  test('a run whose start fails rejects, removes its container, and leaves no connection open: the process exits by itself', async (t) => {
    // Arrange: the client of the scenario is never disposed, so only open connections keep it running.
    await using docker = await connect(t.signal);
    const name = randomUUID();
    const scenario = `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ clock: globalThis, environment: process.env });
try {
  await docker.containers.run({
    Image: ${JSON.stringify(IMAGE)},
    Cmd: ['/no/such/executable'],
    Labels: ${JSON.stringify(await ownerLabels(t.signal))},
    HostConfig: { NetworkMode: 'none' },
  }, { name: ${JSON.stringify(name)} });
  console.log(JSON.stringify({ rejected: false }));
} catch (error) {
  console.log(JSON.stringify({ rejected: true, name: error.name }));
}
`;
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    try {
      // Act
      const result = await runScenario(scenario, environment, t.signal);

      // Assert
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(lastJson(result), {
        rejected: true,
        name: 'DockerEngineError',
      });
      assert.equal(await docker.containers.find(name), undefined);
    } finally {
      await (await docker.containers.find(name))?.remove({ force: true });
    }
  });
});

describe('a request that the engine refuses for one container', () => {
  test('remove() without force of a running container is a ContainerRunningError and keeps the container', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

    // Act
    const removing = container.remove({
      signal: t.signal,
    });

    // Assert
    await assert.rejects(removing, (error: unknown) => {
      assert.ok(error instanceof ContainerRunningError);
      assert.ok(error instanceof DockerEngineError);
      assert.equal(error.container, container.id);
      assert.equal(error.name, 'ContainerRunningError');
      assert.equal(error.status, 409);
      return true;
    });
    assert.equal((await container.inspect()).State?.Running, true);
  });
});

describe('container.stats()', () => {
  test('of a container that was removed rejects with ContainerNotFoundError', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
    await container.remove({ force: true });

    // Act
    const read = container.stats({ signal: t.signal });

    // Assert
    await assert.rejects(read, ContainerNotFoundError);
  });

  test('gives the CPU time in nanoseconds that the cgroup of the container counted', async (t) => {
    // Arrange: a container that keeps a CPU busy, so that its count grows.
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal, {
        Cmd: ['timeout', '60', 'sh', '-c', 'while :; do :; done'],
      }),
    );
    await container.start();
    const counted = async () => {
      const { stdout } = await container.exec(
        { Cmd: ['cat', '/sys/fs/cgroup/cpu.stat'] },
        { signal: t.signal },
      );
      const [, usec] = /^usage_usec (\d+)$/m.exec(stdout) ?? [];
      assert.notEqual(usec, undefined, stdout);
      return Number(usec) * 1000;
    };
    const before = await counted();

    // Act
    const { cpu_stats } = await container.stats({ signal: t.signal });

    // Assert
    const after = await counted();
    const used = cpu_stats.cpu_usage.total_usage;
    assert.ok(before > 0, 'The container used no CPU time');
    assert.ok(before <= used, `${before} <= ${used}`);
    assert.ok(used <= after, `${used} <= ${after}`);
  });

  test('answers without a wait for a second reading', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

    // Act: the engine waits a full second for each reading that it compares.
    const times: number[] = [];
    for (let reading = 0; reading < 3; reading += 1) {
      const from = performance.now();
      await container.stats({ signal: t.signal });
      times.push(performance.now() - from);
    }

    // Assert: the quickest of three, because a busy host can hold up one.
    assert.ok(Math.min(...times) < 900, times.join(' ms, '));
  });
});
