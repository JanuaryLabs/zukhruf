import assert from 'node:assert/strict';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Docker, DockerError } from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';

// A real engine sends no such answer, so an engine on a Unix socket sends it.

test(`containers.inspect() refuses an answer of another shape with a DockerError that names what the engine should have sent`, async () => {
  // Arrange
  await using scratch = await new TemporaryFiles().directory('docker-test-');
  await using engine = await fakeEngine({
    directory: scratch.path,
    apiVersion: '1.51',
    answer: (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ Name: '/web' }));
    },
  });
  await using docker = await Docker.connect({
    clock: globalThis,
    host: engine.host,
  });

  // Act
  const answer = docker.containers.inspect('web');

  // Assert
  await assert.rejects(answer, (error: unknown) => {
    assert.ok(error instanceof DockerError);
    assert.equal(
      error.message,
      `The engine should have answered with a container, but its answer has another shape.`,
    );
    return true;
  });
});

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
