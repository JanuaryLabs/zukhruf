import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { aborted } from 'node:util';

import { DockerTestbed, forLogMessage } from './index.ts';

const image = 'alpine:latest';
const label = 'dev.zukhruf.testing.verification';

/**
 * The script of a server that counts its runs in /shared/runs, a volume that
 * every attempt mounts, and exits with 6 plus that count until it runs the
 * `readyAt`-th time.
 */
const exitsUntil = (readyAt: number): string =>
  `n=$(($(cat /shared/runs 2>/dev/null || echo 0) + 1)); echo $n > /shared/runs; if [ $n -lt ${readyAt} ]; then echo attempt-$n; exit $((6 + n)); fi; echo ready; exec sleep 600`;

test('a dedicated server whose first container exits before it is ready is ready with two start attempts', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  await using shared = await testbed.volume();

  // Act
  await using server = await testbed.serve(
    {
      Image: image,
      Cmd: ['sh', '-c', exitsUntil(2)],
      HostConfig: {
        Mounts: [{ Type: 'volume', Source: shared.name, Target: '/shared' }],
      },
    },
    {
      internalPort: 8080,
      startupAttempts: 2,
      wait: { until: forLogMessage('ready'), timeout: 30_000 },
    },
  );

  // Assert
  assert.equal((await server.container.inspect()).State?.Running, true);
  assert.match((await server.container.logs()).stdout, /^ready\n$/);
});

test('a dedicated server whose first container exits before it is ready rejects with that exit when it has one start attempt', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  await using shared = await testbed.volume();

  // Act
  const failure = await testbed
    .serve(
      {
        Image: image,
        Cmd: ['sh', '-c', exitsUntil(2)],
        HostConfig: {
          Mounts: [{ Type: 'volume', Source: shared.name, Target: '/shared' }],
        },
      },
      {
        internalPort: 8080,
        wait: { until: forLogMessage('ready'), timeout: 30_000 },
      },
    )
    .then(
      () => assert.fail('serve resolved'),
      (error: unknown) => error,
    );

  // Assert
  assert.ok(Error.isError(failure));
  assert.ok(Error.isError(failure.cause));
  assert.match(
    failure.cause.message,
    /exited with code 7 before it was ready:\nattempt-1\n$/,
  );
  assert.equal(failure.cause.cause, undefined);
});

test('a shared server whose first container exits before it is ready is ready with two start attempts', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  await using shared = await testbed.volume();
  const scope = randomUUID();

  try {
    // Act
    const server = await testbed.reuse(
      {
        Image: image,
        Cmd: ['sh', '-c', exitsUntil(2)],
        Labels: { [label]: scope },
        HostConfig: {
          Mounts: [{ Type: 'volume', Source: shared.name, Target: '/shared' }],
        },
      },
      {
        internalPort: 8080,
        startupAttempts: 2,
        wait: { until: forLogMessage('ready'), timeout: 30_000 },
      },
    );

    // Assert
    assert.equal((await server.container.inspect()).State?.Running, true);
    assert.match((await server.container.logs()).stdout, /^ready\n$/);
  } finally {
    // A reuse() server has no disposal: it runs until this process exits.
    for (const { Id } of await client.containers.list({
      all: true,
      filters: { label: [`${label}=${scope}`] },
    }))
      await (
        await client.containers.find(Id)
      )?.remove({ force: true, v: true });
  }
});

test('a dedicated server whose every container exits before it is ready rejects after its start attempts with the last exit, each earlier exit as its cause, and removes every container and volume', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  await using shared = await testbed.volume();
  const scope = randomUUID();
  const labelled = { all: true, filters: { label: [`${label}=${scope}`] } };
  const volumes: string[] = [];

  // Act
  const failure = await testbed
    .serve(
      {
        Image: image,
        // Each container exits a second after its start, so the wait sees it.
        Cmd: ['sh', '-c', `sleep 1; ${exitsUntil(4)}`],
        Labels: { [label]: scope },
        // An anonymous volume of each container, which its removal removes.
        Volumes: { '/scratch': {} },
        HostConfig: {
          Mounts: [{ Type: 'volume', Source: shared.name, Target: '/shared' }],
        },
      },
      {
        internalPort: 8080,
        startupAttempts: 3,
        wait: {
          until: async ({ container }, signal) => {
            const { Mounts } = await container.inspect();
            for (const { Destination, Name } of Mounts ?? [])
              if (Destination === '/scratch' && Name !== undefined)
                volumes.push(Name);
            await aborted(signal, container);
            throw new Error('the server stopped');
          },
          timeout: 30_000,
        },
      },
    )
    .then(
      () => assert.fail('serve resolved'),
      (error: unknown) => error,
    );

  // Assert
  assert.ok(Error.isError(failure));
  assert.match(failure.message, /attempt-3/);
  const exits: string[] = [];
  for (let exit = failure.cause; Error.isError(exit); exit = exit.cause)
    exits.push(exit.message.replace(/^Container \w+ /, ''));
  assert.deepEqual(exits, [
    'exited with code 9 before it was ready:\nattempt-3\n',
    'exited with code 8 before it was ready:\nattempt-2\n',
    'exited with code 7 before it was ready:\nattempt-1\n',
  ]);
  assert.deepEqual(await client.containers.list(labelled), []);
  assert.equal(volumes.length, 3);
  const left = await Promise.all(
    volumes.map((name) => client.volumes.find(name)),
  );
  assert.deepEqual(left, [undefined, undefined, undefined]);
});

test('a dedicated server whose container still runs at its readiness time limit is not replaced', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const served: string[] = [];

  // Act
  const failure = await testbed
    .serve(
      { Image: image, Cmd: ['sleep', '600'] },
      {
        internalPort: 8080,
        startupAttempts: 3,
        wait: {
          until: async ({ container }, signal) => {
            served.push(container.id);
            await aborted(signal, container);
            throw new Error('the wait ended');
          },
          timeout: 1_000,
        },
      },
    )
    .then(
      () => assert.fail('serve resolved'),
      (error: unknown) => error,
    );

  // Assert
  assert.ok(Error.isError(failure));
  assert.match(String(failure.cause), /was not ready within 1000 ms/);
  assert.equal(served.length, 1);
});
