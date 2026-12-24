import assert from 'node:assert/strict';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Docker, DockerError } from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';

// A real engine sends no such answer, so an engine on a Unix socket sends it.

/** Each call reads its own part of an answer; `body` is what a server that is no Docker engine could send. */
const REFUSED: readonly {
  readonly name: string;
  readonly expected: string;
  readonly body: unknown;
  readonly call: (docker: Docker) => Promise<unknown>;
}[] = [
  {
    name: 'containers.inspect()',
    expected: 'a container',
    body: { Name: '/web' },
    call: (docker) => docker.containers.inspect('web'),
  },
  {
    name: 'containers.inspect() with a state that is no object',
    expected: 'a container',
    body: { Id: 'c1', State: 'running' },
    call: (docker) => docker.containers.inspect('web'),
  },
  {
    name: 'containers.create()',
    expected: 'the `Id` of what it created',
    body: { Warnings: [] },
    call: (docker) => docker.containers.create({ Image: 'app:1' }),
  },
  {
    name: 'containers.list()',
    expected: 'a list of containers',
    body: { Id: 'c1' },
    call: (docker) => docker.containers.list(),
  },
  {
    name: 'images.inspect()',
    expected: 'an image',
    body: [],
    call: (docker) => docker.images.inspect('app:1'),
  },
  {
    name: 'images.list()',
    expected: 'a list of images',
    body: [{ RepoTags: [] }],
    call: (docker) => docker.images.list(),
  },
  {
    name: 'images.prune()',
    expected: '`ImagesDeleted` and `SpaceReclaimed`',
    body: { ImagesDeleted: [] },
    call: (docker) => docker.images.prune(),
  },
  {
    name: 'networks.find()',
    expected: 'a network',
    body: { Id: 'n1' },
    call: (docker) => docker.networks.find('front'),
  },
  {
    name: 'networks.list()',
    expected: 'a list of networks',
    body: null,
    call: (docker) => docker.networks.list(),
  },
  {
    name: 'networks.prune()',
    expected: '`NetworksDeleted`',
    body: { NetworksDeleted: [1] },
    call: (docker) => docker.networks.prune(),
  },
  {
    name: 'volumes.find()',
    expected: 'a volume',
    body: { Name: 1 },
    call: (docker) => docker.volumes.find('data'),
  },
  {
    name: 'volumes.list()',
    expected: 'the list `Volumes`',
    body: { Volumes: {} },
    call: (docker) => docker.volumes.list(),
  },
  {
    name: 'info()',
    expected: 'an object about the engine',
    body: 'engine',
    call: (docker) => docker.info(),
  },
];

void test.each(REFUSED, ({ name, expected, body, call }) =>
  test(`${name} refuses an answer of another shape with a DockerError that names what the engine should have sent`, async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(body));
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });

    // Act
    const answer = call(docker);

    // Assert
    await assert.rejects(answer, (error: unknown) => {
      assert.ok(error instanceof DockerError);
      assert.equal(
        error.message,
        `The engine should have answered with ${expected}, but its answer has another shape.`,
      );
      return true;
    });
  }),
);

test('a container whose optional parts are null, as Go writes a nil slice or map, is an answer', async () => {
  // Arrange
  const body = {
    Id: 'c1',
    Mounts: null,
    ExecIDs: null,
    NetworkSettings: { Ports: null, Networks: null },
  };
  await using scratch = await new TemporaryFiles().directory('docker-test-');
  await using engine = await fakeEngine({
    directory: scratch.path,
    apiVersion: '1.51',
    answer: (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    },
  });
  await using docker = await Docker.connect({
    clock: globalThis,
    host: engine.host,
  });

  // Act
  const inspected = await docker.containers.inspect('web');

  // Assert
  assert.deepEqual(inspected, body);
});
