import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  BindSourceNotFoundError,
  ContainerNotFoundError,
  ContainerNotRunningError,
  ContainerRunningError,
  Docker,
  DockerEngineError,
  type EngineApi,
  ImageNotFoundError,
  NameConflictError,
  NetworkNotFoundError,
} from './index.ts';
import {
  IMAGE,
  TEST_LABEL,
  connect,
  heldRun,
  removeLabeled,
} from './testing/engine.ts';
import { fakeEngine } from './testing/fake-engine.ts';
import {
  localEngineSocket,
  skipWithoutLocalEngine,
} from './testing/local-engine.ts';
import { ENTRY, lastJson, runScenario } from './testing/scenario.ts';

const engineSocket = await localEngineSocket(process.env);

/** A body of alpine:3 with the label of this test run, that sleeps when it starts. */
function sleeper(run: string) {
  return {
    Image: IMAGE,
    Cmd: ['sleep', '300'],
    Labels: { [TEST_LABEL]: run },
  };
}

describe('a handle owns its container only when it created it', () => {
  test('disposal of the OwnedContainer from create() removes the container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      let id = '';
      {
        await using owned = await docker.containers.create(sleeper(run));
        await owned.start();
        id = owned.id;

        // Act: the scope ends.
      }

      // Assert
      assert.equal(await docker.containers.find(id), undefined);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a Container from find() has no disposal and keeps acting on the first container after its name is reused', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const name = `zukhruf-test-${run}`;
    try {
      const first = await docker.containers.create(sleeper(run), { name });
      const found = await docker.containers.find(name);
      assert.ok(found);
      await first.remove({ force: true });
      const second = await docker.containers.create(sleeper(run), { name });

      // Act
      const inspected = await found.inspect().then(
        () => undefined,
        (error: unknown) => error,
      );
      // @ts-expect-error A Container has no Symbol.asyncDispose.
      const asyncDispose: keyof typeof found = Symbol.asyncDispose;
      // @ts-expect-error Nor has it Symbol.dispose, which await using also takes.
      const dispose: keyof typeof found = Symbol.dispose;

      // Assert
      assert.ok(inspected instanceof ContainerNotFoundError);
      assert.equal(inspected.container, first.id);
      assert.equal(Reflect.has(found, asyncDispose), false);
      assert.equal(Reflect.has(found, dispose), false);
      assert.equal(found.id, first.id);
      assert.equal((await second.inspect()).Id, second.id);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('answers that are not errors', () => {
  test('start() of a running container and stop() of a stopped one resolve, and remove() of a missing one resolves', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create(sleeper(run));
      await container.start();

      // Act
      await container.start();
      await container.stop({ t: 0 });
      await container.stop({ t: 0 });
      await container.remove();
      await container.remove();

      // Assert
      assert.equal(await docker.containers.find(container.id), undefined);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('three concurrent force removals of one running container all resolve', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create(sleeper(run));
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
    } finally {
      await removeLabeled(docker, run);
    }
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

  test('an abort of the signal ends the wait for a removal in progress with its reason', async () => {
    // Arrange: the removal in progress never ends. After the answer 409, the
    // first inspect tells that the removal is in progress, and each later one
    // is the wait: the signal aborts at the first of those.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const controller = new AbortController();
    const reason = new Error('the caller stopped waiting');
    let inspectsAfterConflict: number | undefined;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const json = (status: number, body: unknown) => {
          response.writeHead(status, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        if (request.method === 'DELETE') {
          inspectsAfterConflict = 0;
          json(409, {
            message: 'removal of container c1 is already in progress',
          });
        } else if (request.method === 'GET') {
          json(200, { Id: 'c1', State: { Status: 'removing' } });
          if (inspectsAfterConflict === undefined) return;
          inspectsAfterConflict += 1;
          if (inspectsAfterConflict === 2) controller.abort(reason);
        }
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const removing = container.remove({ signal: controller.signal });

    // Assert
    await assert.rejects(removing, (error: unknown) => error === reason);
  });
});

describe('container.attach() during a removal', () => {
  void test.each(['removing', 'dead'] as const, (state) =>
    test(`of a container that is ${state} rejects with ContainerNotFoundError, as start() does`, async () => {
      // Arrange
      await using scratch = await new TemporaryFiles().directory(
        'docker-test-',
      );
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
                : { Id: 'c1', State: { Status: state } },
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
    }),
  );
});

describe('containers.createOrGet()', () => {
  test('eight concurrent calls with one name create one container, and each call gives its ID', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const name = `zukhruf-test-${run}`;
    try {
      // Act
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          docker.containers.createOrGet(sleeper(run), {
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
        filters: { label: [`${TEST_LABEL}=${run}`] },
      });
      assert.equal(listed.length, 1);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('a rename', () => {
  test('to a taken name is a NameConflictError, and both containers keep their names', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const taken = `zukhruf-test-${run}`;
    try {
      const owner = await docker.containers.create(sleeper(run), {
        name: taken,
      });
      const other = await docker.containers.create(sleeper(run), {
        name: `${taken}-other`,
      });

      // Act
      const renaming = other.rename(taken);

      // Assert
      await assert.rejects(renaming, (error: unknown) => {
        assert.ok(error instanceof NameConflictError);
        assert.equal(error.kind, 'container');
        assert.equal(error.takenName, taken);
        assert.equal(error.status, 409);
        return true;
      });
      assert.equal((await owner.inspect()).Name, `/${taken}`);
      assert.equal((await other.inspect()).Name, `/${taken}-other`);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('of a removed container is a ContainerNotFoundError with its ID', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create(sleeper(run));
      await container.remove();

      // Act
      const renaming = container.rename(`zukhruf-test-${run}`);

      // Assert
      await assert.rejects(renaming, (error: unknown) => {
        assert.ok(error instanceof ContainerNotFoundError);
        assert.equal(error.container, container.id);
        assert.equal(error.status, 404);
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('that the engine does not answer ends at the abort of its signal, with the reason', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const controller = new AbortController();
    const reason = new Error('the caller stopped waiting');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.method === 'POST') {
          controller.abort(reason);
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ Id: 'c1' }));
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const renaming = container.rename('other', { signal: controller.signal });

    // Assert
    await assert.rejects(renaming, reason);
  });

  test('gives a running container the new name and frees the old one', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const before = `zukhruf-test-${run}-before`;
    const after = `zukhruf-test-${run}-after`;
    try {
      const container = await docker.containers.create(sleeper(run), {
        name: before,
      });
      await container.start();

      // Act
      await container.rename(after);

      // Assert
      assert.equal((await docker.containers.find(after))?.id, container.id);
      assert.equal(await docker.containers.find(before), undefined);
      assert.equal((await container.inspect()).State?.Status, 'running');
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('a create that the engine refuses', () => {
  test('a taken name is a NameConflictError with the taken name', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const name = `zukhruf-test-${run}`;
    try {
      await docker.containers.create(sleeper(run), { name });

      // Act
      const creating = docker.containers.create(sleeper(run), { name });

      // Assert
      await assert.rejects(creating, (error: unknown) => {
        assert.ok(error instanceof NameConflictError);
        assert.ok(error instanceof DockerEngineError);
        assert.equal(error.kind, 'container');
        assert.equal(error.takenName, name);
        assert.equal(error.name, 'NameConflictError');
        assert.equal(error.status, 409);
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an image that is not on the engine is an ImageNotFoundError with the image', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const image = `zukhruf-missing-${run}:1`;
    try {
      // Act
      const creating = docker.containers.create({
        ...sleeper(run),
        Image: image,
      });

      // Assert
      await assert.rejects(creating, (error: unknown) => {
        assert.ok(error instanceof ImageNotFoundError);
        assert.equal(error.image, image);
        assert.equal(error.status, 404);
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a bind mount whose source does not exist is a BindSourceNotFoundError with the path, also when it has a line break', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const source = `/zukhruf-missing-${run}\nsecond line`;
    try {
      // Act
      const creating = docker.containers.create({
        ...sleeper(run),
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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('start() of a container on a network that does not exist is a NetworkNotFoundError with the network', async (t) => {
    // Arrange: the engine creates the container (201) and refuses the start.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const network = `zukhruf-missing-${run}`;
    try {
      const container = await docker.containers.create({
        ...sleeper(run),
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
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('a create whose image another caller pulls at the same time', () => {
  test(
    'two creates that get 404 while the pull of another caller lands both give a container',
    { skip: skipWithoutLocalEngine(engineSocket) },
    async (t) => {
      // Arrange
      await using scratch = await new TemporaryFiles().directory('docker-');
      await using direct = await connect(IMAGE, t.signal);
      const run = await heldRun(t.signal);
      const image = `zukhruf-pulled-${run}:1`;
      // A proxy in front of the engine holds each 404 of a create until the
      // other caller's image lands, here as a tag of an image the engine has.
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
          landed ??= direct.images.tag(IMAGE, image);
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
          docker.containers.create({ ...sleeper(run), Image: image }),
          docker.containers.create({ ...sleeper(run), Image: image }),
        ]);

        // Assert
        assert.ok(held > 0);
        for (const container of created) {
          assert.equal((await container.inspect()).Config?.Image, image);
        }
      } finally {
        proxy.close();
        await removeLabeled(direct, run);
        await direct.images.remove(image);
      }
    },
  );
});

describe('containers.run()', () => {
  test('a run whose start fails rejects, removes its container, and leaves no connection open: the process exits by itself', async (t) => {
    // Arrange: the client of the scenario is never disposed, so only open connections keep it running.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const scenario = `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ clock: globalThis, environment: process.env });
try {
  await docker.containers.run({
    Image: ${JSON.stringify(IMAGE)},
    Cmd: ['/no/such/executable'],
    Labels: { ${JSON.stringify(TEST_LABEL)}: ${JSON.stringify(run)} },
  });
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
      const left = await docker.containers.list({
        all: true,
        filters: { label: [`${TEST_LABEL}=${run}`] },
      });
      assert.deepEqual(left, []);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('a request that the engine refuses for one container', () => {
  test('remove() without force of a running container is a ContainerRunningError and keeps the container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create(sleeper(run));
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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('start() of a removed container is a ContainerNotFoundError with its ID', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create(sleeper(run));
      await container.remove();

      // Act
      const starting = container.start();

      // Assert
      await assert.rejects(starting, (error: unknown) => {
        assert.ok(error instanceof ContainerNotFoundError);
        assert.equal(error.container, container.id);
        assert.equal(error.status, 404);
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('start() that races a removal without force runs the container or is a ContainerNotFoundError with its ID', async (t) => {
    // Arrange: the engine answers a start during the removal with 409 "marked for removal", after it with 404.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      for (let round = 0; round < 10; round += 1) {
        const container = await docker.containers.create(sleeper(run));
        const other = await docker.containers.find(container.id);
        assert.ok(other);

        // Act
        const [started, removed] = await Promise.allSettled([
          container.start(),
          other.remove(),
        ]);

        // Assert: exactly one wins, and a lost start names the container as gone.
        if (started.status === 'fulfilled') {
          assert.equal(removed.status, 'rejected');
          assert.ok(removed.reason instanceof ContainerRunningError);
          await container.remove({ force: true });
        } else {
          assert.equal(removed.status, 'fulfilled');
          const error: unknown = started.reason;
          assert.ok(
            error instanceof ContainerNotFoundError,
            `round ${round}: ${String(error)}`,
          );
          assert.equal(error.container, container.id);
        }
      }
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('start() that gets 409 "marked for removal" and an inspect that finds the container dead is a ContainerNotFoundError with its ID', async () => {
    // Arrange: moby marks the container Dead during the removal and resets
    // RemovalInProgress at its end, so an inspect that waited on the lock of
    // the container reads 'dead' (CI run 40297823395).
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const json = (status: number, body: unknown) => {
          response.writeHead(status, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        if (
          request.method === 'POST' &&
          request.url === '/v1.51/containers/c1/start'
        ) {
          json(409, {
            message: 'container is marked for removal and cannot be started',
          });
        } else if (
          request.method === 'GET' &&
          request.url === '/v1.51/containers/c1/json'
        ) {
          json(200, { Id: 'c1', State: { Status: 'dead', Dead: true } });
        } else {
          json(404, { message: 'page not found' });
        }
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const starting = container.start();

    // Assert
    await assert.rejects(starting, (error: unknown) => {
      assert.ok(error instanceof ContainerNotFoundError, String(error));
      assert.equal(error.container, 'c1');
      assert.equal(error.status, 409);
      return true;
    });
  });
});

describe('container.kill()', () => {
  test('a kill of a created container is a ContainerNotRunningError with the state created', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create(sleeper(run));

      // Act
      const killing = container.kill();

      // Assert
      await assert.rejects(killing, (error: unknown) => {
        assert.ok(error instanceof ContainerNotRunningError);
        assert.equal(error.container, container.id);
        assert.equal(error.state, 'created');
        assert.equal(error.status, 409);
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a container goes through pause, unpause, restart and kill, and wait() gives its exit code', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create(sleeper(run));
      await container.start();

      // Act
      await container.pause();
      const paused = (await container.inspect()).State?.Status;
      await container.unpause();
      const startedBefore = (await container.inspect()).State?.StartedAt;
      await container.restart({ t: 0 });
      const restarted = (await container.inspect()).State;
      await container.kill('SIGKILL');
      const waited = await container.wait({ condition: 'not-running' });

      // Assert
      assert.equal(paused, 'paused');
      assert.equal(restarted?.Status, 'running');
      assert.notEqual(restarted.StartedAt, startedBefore);
      assert.equal(waited.StatusCode, 137);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('container.commit()', () => {
  test('a commit of a stopped container gives the ID of an image that holds the files of the container, and a new container from that image reads them', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const reference = `zukhruf-test-${run}:template`;
    try {
      const container = await docker.containers.create(sleeper(run));
      await container.start();
      await container.writeFiles([
        { path: '/template/ready', data: 'prepared once' },
      ]);
      await container.stop({ t: 0 });

      // Act
      const image = await container.commit({
        reference,
        comment: 'a sandbox template',
        changes: ['ENV TEMPLATE=1'],
      });

      // Assert
      const inspected = await docker.images.inspect(reference);
      assert.equal(inspected?.Id, image.ID);
      assert.equal(inspected.Comment, 'a sandbox template');
      assert.ok(inspected.Config?.Env?.includes('TEMPLATE=1'));
      const result = await docker.containers.run({
        Image: reference,
        Cmd: ['cat', '/template/ready'],
        Labels: { [TEST_LABEL]: run },
      });
      assert.deepEqual(
        { exitCode: result.exitCode, stdout: result.stdout },
        { exitCode: 0, stdout: 'prepared once' },
      );
    } finally {
      await removeLabeled(docker, run);
      await docker.images.remove(reference);
    }
  });

  test('a commit of a missing container is a ContainerNotFoundError with its ID, and no image gets the name', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const reference = `zukhruf-test-${run}:missing`;
    try {
      const container = await docker.containers.create(sleeper(run));
      await container.remove();

      // Act
      const committing = container.commit({ reference });

      // Assert
      await assert.rejects(committing, (error: unknown) => {
        assert.ok(error instanceof ContainerNotFoundError);
        assert.ok(error instanceof DockerEngineError);
        assert.equal(error.container, container.id);
        assert.equal(error.status, 404);
        assert.deepEqual(error.request, { method: 'POST', path: '/commit' });
        return true;
      });
      assert.equal(await docker.images.inspect(reference), undefined);
    } finally {
      await removeLabeled(docker, run);
      await docker.images.remove(reference);
    }
  });
});

describe('container.port()', () => {
  test('a published port gives its host and port, and an unpublished port gives undefined', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        ...sleeper(run),
        ExposedPorts: { '80/tcp': {}, '81/tcp': {} },
        HostConfig: {
          PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] },
        },
      });
      await container.start();

      // Act
      const published = await container.port(80);
      const unpublished = await container.port(81);
      const otherProtocol = await container.port(80, 'udp');

      // Assert
      assert.equal(published?.host, '127.0.0.1');
      assert.ok(Number.isInteger(published.port));
      assert.ok(published.port > 0);
      assert.equal(unpublished, undefined);
      assert.equal(otherProtocol, undefined);
    } finally {
      await removeLabeled(docker, run);
    }
  });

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

describe('containers.inspect()', () => {
  test('an answer of the engine that is an error and not a 404 rejects with DockerEngineError', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const status = request.url?.includes('/denied/') ? 403 : 500;
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ message: `the engine says ${status}` }));
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const connected = engine.paths.length;

    // Act
    const broken = await docker.containers.inspect('broken').then(
      () => undefined,
      (error: unknown) => error,
    );
    const denied = await docker.containers.inspect('denied').then(
      () => undefined,
      (error: unknown) => error,
    );

    // Assert
    assert.ok(broken instanceof DockerEngineError);
    assert.equal(broken.status, 500);
    assert.equal(broken.message, 'the engine says 500');
    assert.deepEqual(broken.request, {
      method: 'GET',
      path: '/containers/broken/json',
    });
    assert.ok(denied instanceof DockerEngineError);
    assert.equal(denied.status, 403);
    assert.deepEqual(engine.paths.slice(connected), [
      '/v1.51/containers/broken/json',
      '/v1.51/containers/denied/json',
    ]);
  });

  test('an abort of the signal rejects with its reason', async () => {
    // Arrange: the engine never answers the inspect.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const controller = new AbortController();
    const reason = new Error('the caller stopped waiting');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: () => controller.abort(reason),
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });

    // Act
    const inspecting = docker.containers.inspect('c1', {
      signal: controller.signal,
    });

    // Assert
    await assert.rejects(inspecting, (error: unknown) => error === reason);
  });

  test('a name and an ID that no container has give undefined', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = randomUUID();

    // Act
    const byName = await docker.containers.inspect(`zukhruf-test-${run}`);
    const byId = await docker.containers.inspect(
      `${run}${run}`.replaceAll('-', ''),
    );

    // Assert
    assert.equal(byName, undefined);
    assert.equal(byId, undefined);
  });

  test('the ID and the name of a container each give the inspect answer of that container', async (t) => {
    // Arrange: a second container shows that the answer is of the one asked for.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const name = `zukhruf-test-${run}`;
    try {
      const container = await docker.containers.create(
        { ...sleeper(run), Env: [`SCAN_TOKEN=${run}`] },
        { name },
      );
      await docker.containers.create(sleeper(run));
      await container.start();

      // Act
      const byId = await docker.containers.inspect(container.id);
      const byName = await docker.containers.inspect(name);

      // Assert
      for (const answer of [byId, byName]) {
        assert.equal(answer?.Id, container.id);
        assert.equal(answer.Name, `/${name}`);
        assert.equal(answer.State?.Running, true);
        assert.ok(answer.Config?.Env?.includes(`SCAN_TOKEN=${run}`));
        assert.equal(answer.Config?.Labels?.[TEST_LABEL], run);
        assert.notEqual(
          answer.NetworkSettings?.Networks?.['bridge']?.IPAddress ?? '',
          '',
        );
      }
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('one call sends one request, for a container that exists and for one that is missing', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url !== '/v1.51/containers/c1/json') {
          response.writeHead(404, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ message: 'No such container' }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({ Id: 'c1', Config: { Env: ['PGPORT=5432'] } }),
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const connected = engine.paths.length;

    // Act
    const found = await docker.containers.inspect('c1');
    const missing = await docker.containers.inspect('c2');

    // Assert
    assert.deepEqual(found, { Id: 'c1', Config: { Env: ['PGPORT=5432'] } });
    assert.equal(missing, undefined);
    assert.deepEqual(engine.paths.slice(connected), [
      '/v1.51/containers/c1/json',
      '/v1.51/containers/c2/json',
    ]);
  });
});

describe('containers.list()', () => {
  test('a label filter gives only the containers with that label', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const other = await heldRun(t.signal);
    try {
      const labeled = await docker.containers.create(sleeper(run));
      await docker.containers.create(sleeper(other));

      // Act
      const created = await docker.containers.list({
        all: true,
        filters: { label: [`${TEST_LABEL}=${run}`] },
      });
      const running = await docker.containers.list({
        filters: { label: [`${TEST_LABEL}=${run}`] },
      });

      // Assert
      assert.deepEqual(
        created.map((summary) => summary.Id),
        [labeled.id],
      );
      assert.deepEqual(running, []);
    } finally {
      await removeLabeled(docker, run);
      await removeLabeled(docker, other);
    }
  });
});

describe('HostConfig', () => {
  test('the engine keeps each field of the docker run flags of a sandbox, and an inspect gives each one back', async (t) => {
    // Arrange: values that each engine accepts at the create, and that differ from
    // what the engine stores for an omitted field, so a field the request drops fails
    // the test. -1 is the MemorySwap that every engine keeps: with no swap accounting,
    // the engine changes a positive value to -1. The container never starts: on a host
    // with no GPU, the start of a DeviceRequests entry fails with 500.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const hostConfig = {
      Memory: 256 * 1024 ** 2,
      MemorySwap: -1,
      CpusetCpus: '0',
      Ulimits: [{ Name: 'nofile', Soft: 1024, Hard: 2048 }],
      Sysctls: { 'net.ipv4.ip_unprivileged_port_start': '80' },
      Runtime: 'io.containerd.runc.v2',
      Dns: ['9.9.9.9'],
      Devices: [
        {
          PathOnHost: '/dev/fuse',
          PathInContainer: '/dev/fuse',
          CgroupPermissions: 'rwm',
        },
      ],
      DeviceRequests: [
        {
          Driver: '',
          Count: -1,
          DeviceIDs: [],
          Capabilities: [['gpu']],
          Options: {},
        },
      ],
    } satisfies EngineApi.HostConfig;
    try {
      // Act
      await using container = await docker.containers.create({
        ...sleeper(run),
        HostConfig: hostConfig,
      });
      const inspected = await container.inspect();

      // Assert
      const echoed = Object.fromEntries(
        Object.keys(hostConfig).map((field) => [
          field,
          Reflect.get(Object(inspected.HostConfig), field),
        ]),
      );
      assert.deepEqual(echoed, hostConfig);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});
