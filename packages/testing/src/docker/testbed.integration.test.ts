import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { aborted } from 'node:util';

import pg from 'pg';

import { untilAborted } from '@zukhruf/async';
import { ConnectionFailedError, ContainerNotFoundError } from '@zukhruf/docker';
import { Command, ExitError } from '@zukhruf/process';

import { retryUntilReady, waitFor } from '../async/index.ts';
import { library, nextLine } from '../testing/child-process.ts';
import { engineAddress } from '../testing/current-engine.ts';
import { JsonObject } from '../testing/json-object.ts';
import { DockerTestbed, type SharedDocker, forLogMessage } from './index.ts';

const image = 'alpine:latest';

/**
 * Removes each container that carries `label=value`. A reuse() server runs
 * until this process exits, so only this removes it at the end of a test.
 */
async function removeLabelled(
  docker: SharedDocker,
  label: string,
): Promise<void> {
  for (const { Id } of await docker.containers.list({
    all: true,
    filters: { label: [label] },
  }))
    await (await docker.containers.find(Id))?.remove({ force: true, v: true });
}

test('a served database answers from this machine at the address of the engine’s host and the port that the engine published there, with no SSH channel, and the engine publishes it on that address only', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });

  // Act
  await using server = await testbed.serve(
    { Image: 'postgres:18-alpine', Env: ['POSTGRES_PASSWORD=test'] },
    {
      internalPort: 5432,
      wait: {
        until: ({ container }) =>
          retryUntilReady(
            async () => {
              const { exitCode, output } = await container.exec({
                Cmd: ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
              });
              if (exitCode !== 0) throw new Error(output);
            },
            { maxRetryTime: 60_000 },
          ),
        timeout: 60_000,
      },
    },
  );

  // Assert
  const client = new pg.Client({
    host: server.host,
    port: server.port,
    user: 'postgres',
    password: 'test',
    connectionTimeoutMillis: 3_000,
  });
  try {
    await client.connect();
    assert.deepEqual((await client.query('SELECT 42 AS value')).rows, [
      { value: 42 },
    ]);
  } finally {
    await client.end();
  }
  const address = await engineAddress();
  const inspected = await server.container.inspect();
  assert.deepEqual(inspected.NetworkSettings?.Ports?.['5432/tcp'], [
    { HostIp: address, HostPort: String(server.port) },
  ]);
  assert.equal(server.host, address);
});

test('run gives the output and a non-zero exit code of a container, and removes it', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const scope = randomUUID();

  // Act: the container's hostname is the start of its id.
  const result = await testbed.run({
    Image: image,
    Cmd: ['sh', '-c', 'echo printed; hostname >&2; exit 3'],
    Labels: { 'dev.zukhruf.testing.verification': scope },
  });

  // Assert
  const id = result.stderr.trim();
  assert.match(id, /^[\da-f]{12}$/);
  assert.deepEqual(
    { exitCode: result.exitCode, stdout: result.stdout },
    { exitCode: 3, stdout: 'printed\n' },
  );
  const client = await testbed.client();
  assert.equal(await client.containers.find(id), undefined);
});

test('a served server whose container exits before it is ready is removed, and the failure has its output and its exit code as its cause', async () => {
  // Arrange: the container waits on a FIFO, so it publishes its port, and
  // exits when the readiness check writes the FIFO.
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  const scope = randomUUID();
  const served: string[] = [];

  // Act
  const failure = await testbed
    .serve(
      {
        Image: image,
        Cmd: [
          'sh',
          '-c',
          `mkfifo /tmp/exit; echo printed-${scope}; read -r _ < /tmp/exit; exit 3`,
        ],
        Labels: { 'dev.zukhruf.testing.verification': scope },
      },
      {
        internalPort: 8080,
        wait: {
          until: async ({ container }, exited) => {
            served.push(container.id);
            await container.exec({ Cmd: ['sh', '-c', 'echo > /tmp/exit'] });
            // The signal aborts after the exit has failed the acquisition.
            await aborted(exited, container);
            throw new Error('the server stopped');
          },
          timeout: 60_000,
        },
      },
    )
    .then(
      () => assert.fail('serve resolved'),
      (error: unknown) => error,
    );

  // Assert
  assert.ok(Error.isError(failure));
  assert.match(failure.message, new RegExp(`printed-${scope}`));
  assert.ok(Error.isError(failure.cause));
  assert.match(
    failure.cause.message,
    /exited with code 3 before it was ready:\n/,
  );
  assert.equal(served.length, 1);
  // serve() awaits the forced removal before it rejects.
  assert.equal(await client.containers.find(served[0] ?? ''), undefined);
});

test('an engine that does not answer fails the first acquisition with Docker is required, and the connection failure as cause', async () => {
  // Arrange
  const testbed = new DockerTestbed({
    environment: {
      DOCKER_HOST: 'unix:///nonexistent/docker-test.sock',
      DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    },
  });

  // Act
  const failure = await testbed.start({ Image: image }).then(
    () => assert.fail('the acquisition succeeded'),
    (error: unknown) => error,
  );

  // Assert
  assert.ok(Error.isError(failure));
  assert.equal(
    failure.message,
    'Docker is required for container-backed tests',
  );
  assert.ok(failure.cause instanceof ConnectionFailedError);
});

test('processes that reuse one configuration at the same time get one server, and a server ends with its last user', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  const scope = randomUUID();
  const configuration = (use: string) => ({
    Image: image,
    Cmd: ['sh', '-c', 'while true; do nc -l -p 8080 < /dev/null; done'],
    Labels: { 'dev.zukhruf.testing.verification': scope, use },
  });
  const reuse = async (use: string) => {
    const run = await new Command(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          import { DockerTestbed } from ${library};
          const testbed = new DockerTestbed({ environment: process.env });
          const server = await testbed.reuse(${JSON.stringify(configuration(use))}, { internalPort: 8080 });
          process.stdout.write(server.container.id);
        `,
      ],
      { name: 'reuser', env: process.env, clock: globalThis },
    ).run({ signal: t.signal });
    if (run.exitCode !== 0) throw new ExitError('reuser', run);
    return run.stdout;
  };
  try {
    const held = await testbed.reuse(configuration('held'), {
      internalPort: 8080,
    });

    // Act
    const others = await Promise.all([reuse('held'), reuse('held')]);
    const left = await reuse('left');

    // Assert
    assert.deepEqual(others, [held.container.id, held.container.id]);
    assert.equal((await held.container.inspect()).State?.Running, true);
    const ending = await client.containers.find(left);
    await ending
      ?.wait({ condition: 'removed', signal: t.signal })
      .catch((error: unknown) => {
        if (!(error instanceof ContainerNotFoundError)) throw error;
      });
    assert.equal(await client.containers.find(left), undefined);
  } finally {
    await removeLabelled(client, `dev.zukhruf.testing.verification=${scope}`);
  }
});

test('a killed process leaves no volume of volume(), and no volume, network or container that another client created with the labels of defaults()', async (t) => {
  // Arrange: the process creates its objects through a client of its own, as a
  // launcher does, so only the labels tie them to the process.
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  await testbed.image(image, (docker) => docker.images.pull(image));
  const name = `zukhruf-testing-verification-${randomUUID()}`;
  await using child = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
        import { DockerTestbed } from ${library};
        const testbed = new DockerTestbed({ environment: process.env });
        const volume = await testbed.volume();
        const { Labels } = await testbed.defaults();
        const launcher = await Docker.connect({ clock: globalThis, environment: process.env });
        const other = await launcher.volumes.create({ Labels });
        const network = await launcher.networks.create({ Name: ${JSON.stringify(name)}, Labels });
        const container = await launcher.containers.create({ Image: ${JSON.stringify(image)}, Cmd: ['sleep', '600'], Labels });
        await container.start();
        console.log(JSON.stringify({ volumes: [volume.name, other.name], network: network.id, container: container.id }));
        setInterval(() => {}, 60_000);
      `,
    ],
    { name: 'test process', env: process.env, clock: globalThis },
  ).start({ stdin: 'ignore', stderr: 'inherit' });
  const line = await untilAborted(
    nextLine(child.lines()[Symbol.asyncIterator]()),
    t.signal,
  );
  const printed = JsonObject.parse(line);
  const made = {
    volumes: printed.texts('volumes'),
    network: printed.text('network'),
    container: printed.text('container'),
  };
  const left = async () =>
    (
      await Promise.all([
        ...made.volumes.map((volume) => client.volumes.find(volume)),
        client.networks.find(made.network),
        client.containers.find(made.container),
      ])
    ).filter((found) => found !== undefined).length;
  try {
    const whileItLives = await left();

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    assert.equal(whileItLives, 4);
    await waitFor(async () => assert.equal(await left(), 0), {
      signal: t.signal,
      interval: 200,
    });
  } finally {
    await (
      await client.containers.find(made.container)
    )?.remove({ force: true });
    await (await client.networks.find(made.network))?.remove();
    for (const volume of made.volumes)
      await (await client.volumes.find(volume))?.remove({ force: true });
  }
});

test('of two processes that need one absent image at once, one builds it and the other waits and gets that image, and a caller that comes later builds nothing (#9656)', async () => {
  // Arrange: each build tags its image also with a tag of its own process, so
  // the tags on the engine tell which processes built. The step takes longer
  // than the start of the second process. BuildKit runs it once also for two
  // builds, so its value tells only that both processes got one image.
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  await client.images.pull('busybox:1.37.0');
  const repository = 'zukhruf-testing-build-verification';
  const scope = randomUUID();
  const tag = `${repository}:${scope}`;
  const own = (builder: number) => `${repository}:${scope}-${builder}`;
  const dockerfile = `FROM busybox:1.37.0\nRUN sleep 3 && cat /proc/sys/kernel/random/uuid > /built-${scope}\n`;
  const read = ['cat', `/built-${scope}`];
  const builder = (index: number) =>
    new Command(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
        import { once } from 'node:events';
        import { createInterface } from 'node:readline';
        import { DockerTestbed } from ${library};
        const testbed = new DockerTestbed({ environment: process.env });
        await testbed.client();
        console.log('ready');
        const go = createInterface({ input: process.stdin });
        await once(go, 'line');
        go.close();
        await testbed.image(${JSON.stringify(tag)}, (engine) =>
          engine.images.build(
            { files: [{ path: 'Dockerfile', data: ${JSON.stringify(dockerfile)} }] },
            { t: [${JSON.stringify(tag)}, ${JSON.stringify(own(index))}], labels: { 'dev.zukhruf.testing.verification': ${JSON.stringify(scope)} } },
          ),
        );
        console.log((await testbed.run({ Image: ${JSON.stringify(tag)}, Cmd: ${JSON.stringify(read)} })).stdout.trim());
        `,
      ],
      { name: `builder ${index}`, env: process.env, clock: globalThis },
    ).start({ stderr: 'inherit' });
  try {
    await using first = await builder(0);
    await using second = await builder(1);
    const builders = [first, second].map((child) => ({
      child,
      lines: child.lines()[Symbol.asyncIterator](),
    }));
    assert.deepEqual(
      await Promise.all(builders.map(({ lines }) => nextLine(lines))),
      ['ready', 'ready'],
    );

    // Act
    for (const { child } of builders) child.stdin.end('go\n');
    const seen = await Promise.all(
      builders.map(async ({ child, lines }) => {
        const value = await nextLine(lines);
        assert.deepEqual(await child.ended, { exitCode: 0 });
        return value;
      }),
    );
    await testbed.image(tag, () =>
      assert.fail('the engine has the image, so nothing builds it'),
    );

    // Assert
    const builds = await Promise.all(
      [own(0), own(1)].map((name) => client.images.inspect(name)),
    );
    assert.equal(
      builds.filter((built) => built !== undefined).length,
      1,
      'one process built the image',
    );
    assert.match(String(seen[0]), /^[\da-f-]{36}$/);
    assert.equal(seen[1], seen[0]);
  } finally {
    for (const reference of [tag, own(0), own(1)])
      await client.images.remove(reference, { force: true });
  }
});

test('a caller whose build of an absent image fails rejects with that failure, and the next caller builds the image', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  await client.images.pull('busybox:1.37.0');
  const scope = randomUUID();
  const tag = `zukhruf-testing-build-verification:${scope}`;
  const failure = new Error('the build failed');
  try {
    // Act
    const first = testbed.image(tag, () => Promise.reject(failure));
    await assert.rejects(first, failure);
    await testbed.image(
      tag,
      (docker, cancel) =>
        docker.images.build(
          { files: [{ path: 'Dockerfile', data: 'FROM busybox:1.37.0\n' }] },
          {
            t: tag,
            labels: { 'dev.zukhruf.testing.verification': scope },
            ...cancel,
          },
        ),
      { signal: t.signal },
    );

    // Assert
    assert.notEqual(await client.images.inspect(tag), undefined);
  } finally {
    await client.images.remove(tag, { force: true });
  }
});

test('a wait strategy that never settles, and ignores its signal, rejects at its startup time limit', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });

  // Act, Assert
  await assert.rejects(
    testbed.serve(
      { Image: 'alpine:latest', Cmd: ['sleep', '600'] },
      {
        internalPort: 80,
        wait: {
          until: () => new Promise<void>(() => {}),
          timeout: 1000,
        },
      },
    ),
    (error: unknown) =>
      Error.isError(error) &&
      /was not ready within 1000 ms/.test(String(error.cause)),
  );
});

test('start with a wait rejects with the exit code and output of a container that exits first, and removes it', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  const name = `zukhruf-testing-start-${randomUUID()}`;

  // Act
  await assert.rejects(
    testbed.start(
      { Image: 'alpine:latest', Cmd: ['sh', '-c', 'echo bye; exit 3'] },
      { name, wait: { until: forLogMessage('ready'), timeout: 30_000 } },
    ),
    /exited with code 3 before it was ready:\nbye/,
  );

  // Assert
  assert.equal(await client.containers.find(name), undefined);
});

test('a wait strategy that rejects once its container stopped gets the exit of the container, not its own error (#4913)', async (t) => {
  // Arrange: the strategy rejects as soon as the engine says that the
  // container stopped, which can come before the end of the attach.
  const testbed = new DockerTestbed({ environment: process.env });

  // Act, Assert
  await assert.rejects(
    testbed.serve(
      {
        Image: 'alpine:latest',
        Cmd: ['sh', '-c', 'sleep 1; echo bye; exit 3'],
      },
      {
        internalPort: 80,
        wait: {
          until: async ({ container }) => {
            await container.wait({
              condition: 'not-running',
              signal: t.signal,
            });
            throw new Error('the server stopped');
          },
          timeout: 30_000,
        },
      },
    ),
    (error: unknown) =>
      Error.isError(error) &&
      /exited with code 3 before it was ready:\nbye/.test(String(error.cause)),
  );
});
