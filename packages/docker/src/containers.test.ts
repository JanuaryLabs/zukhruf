import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  BindSourceNotFoundError,
  ContainerNotFoundError,
  ContainerRunningError,
  Docker,
  DockerEngineError,
  ImageNotFoundError,
  NetworkNotFoundError,
} from './index.ts';
import { IMAGE, TEST_LABEL, connect, containerBody } from './testing/engine.ts';
import { fakeEngine } from './testing/fake-engine.ts';
import { ENTRY, lastJson, runScenario } from './testing/scenario.ts';

describe('answers that are not errors', () => {
  test('start() of a running container and stop() of a stopped one resolve, and remove() of a missing one resolves', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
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
    await using docker = await connect(IMAGE, t.signal);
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

describe('a removal that is already in progress', () => {
  test('when the other removal fails and leaves the container dead, remove() sends a forced removal again and resolves when an inspect gets 404', async (t) => {
    // Arrange: the first DELETE meets a removal in progress, which then fails. A wait for removed never answers.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const deletes: string[] = [];
    let inspects = 0;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const url = new URL(request.url ?? '', 'http://engine');
        const json = (status: number, body: unknown) => {
          response.writeHead(status, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        if (request.method === 'DELETE') {
          deletes.push(url.search);
          if (deletes.length === 1) {
            json(409, {
              message: 'removal of container c1 is already in progress',
            });
          } else {
            response.writeHead(204).end();
          }
        } else if (request.method === 'GET') {
          inspects += 1;
          if (deletes.length >= 2) json(404, { message: 'No such container' });
          else {
            json(200, {
              Id: 'c1',
              State: { Status: inspects <= 2 ? 'removing' : 'dead' },
            });
          }
        }
        // Each other request, such as a wait, gets no answer.
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const removing = container.remove({
      v: true,
      signal: t.signal,
    });

    // Assert
    await removing;
    assert.equal(deletes.length, 2);
    const again = new URLSearchParams(deletes[1]);
    assert.equal(again.get('force'), 'true');
    assert.equal(again.get('v'), 'true');
  });
});

describe('container.attach() during a removal', () => {
  test('of a container that is dead rejects with ContainerNotFoundError, as start() does', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const refused = request.method === 'POST';
        response.writeHead(refused ? 409 : 200, {
          'Content-Type': 'application/json',
        });
        response.end(
          JSON.stringify(
            refused
              ? { message: 'container is marked for removal' }
              : { Id: 'c1', State: { Status: 'dead' } },
          ),
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const failures = await Promise.all(
      [container.attach({ stdin: true }), container.start()].map((call) =>
        call.then(
          () => undefined,
          (error: unknown) => error,
        ),
      ),
    );

    // Assert
    for (const failure of failures) {
      assert.ok(failure instanceof ContainerNotFoundError);
      assert.equal(failure.container, 'c1');
    }
  });
});

describe('containers.createOrGet()', () => {
  test('eight concurrent calls with one name create one container, and each call gives its ID', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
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
    await using docker = await connect(IMAGE, t.signal);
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
    await using docker = await connect(IMAGE, t.signal);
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
    await using docker = await connect(IMAGE, t.signal);
    const network = `zukhruf-missing-${randomUUID()}`;
    // Without AutoRemove, which removes the container when its start fails.
    await using container = await docker.containers.create({
      Image: IMAGE,
      Labels: { [TEST_LABEL]: network },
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
    await using docker = await connect(IMAGE, t.signal);
    const name = randomUUID();
    const scenario = `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ clock: globalThis, environment: process.env });
try {
  await docker.containers.run({
    Image: ${JSON.stringify(IMAGE)},
    Cmd: ['/no/such/executable'],
    Labels: { ${JSON.stringify(TEST_LABEL)}: '' },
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
    await using docker = await connect(IMAGE, t.signal);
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

describe('container.port()', () => {
  test('a binding of each interface gives the IPv4 loopback address before the IPv6 one', async () => {
    // Arrange: the Ports of inspects of Docker Desktop for `-p 80` and
    // `-p '[::]::81'`, with the IPv6 binding of port 80 put first.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url !== '/v1.51/containers/abc/json') {
          response.writeHead(404).end('{"message":"page not found"}');
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            Id: 'abc',
            NetworkSettings: {
              Ports: {
                '80/tcp': [
                  { HostIp: '::', HostPort: '59298' },
                  { HostIp: '0.0.0.0', HostPort: '59298' },
                ],
                '81/tcp': [{ HostIp: '::', HostPort: '59299' }],
                '82/tcp': null,
              },
            },
          }),
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('abc');
    assert.ok(container);

    // Act
    const both = await container.port(80);
    const ipv6 = await container.port(81);
    const exposed = await container.port(82);

    // Assert
    assert.deepEqual(both, { host: '127.0.0.1', port: 59298 });
    assert.deepEqual(ipv6, { host: '::1', port: 59299 });
    assert.equal(exposed, undefined);
  });
});
