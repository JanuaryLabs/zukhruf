import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DockerTestbed } from './index.ts';

const image = 'alpine:latest';

test('a container keeps what it printed after its command exits, until disposal removes it', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();

  await using container = await testbed.start({
    Image: image,
    Cmd: ['sh', '-c', 'echo printed; echo complained >&2'],
  });

  await container.wait({ condition: 'not-running', signal: t.signal });
  assert.equal((await container.inspect()).State?.Status, 'exited');

  // Act
  const { output } = await container.logs();
  await container[Symbol.asyncDispose]();

  // Assert
  assert.deepEqual(output.trimEnd().split('\n').toSorted(), [
    'complained',
    'printed',
  ]);
  assert.equal(await client.containers.find(container.id), undefined);
});

test('disposing a volume removes it', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  const volume = await testbed.volume();
  assert.equal((await client.volumes.find(volume.name))?.name, volume.name);

  // Act
  await volume[Symbol.asyncDispose]();

  // Assert
  assert.equal(await client.volumes.find(volume.name), undefined);
});
