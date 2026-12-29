import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  BindSourceNotFoundError,
  ContainerNotFoundError,
  ContainerRunningError,
  DockerEngineError,
  ImageNotFoundError,
  NetworkNotFoundError,
} from '@zukhruf/docker';

import {
  IMAGE,
  TEST_LABEL,
  connect,
  containerBody,
  ownerLabels,
} from './testing/engine.ts';
import { ENTRY, lastJson, runScenario } from './testing/scenario.ts';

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
