import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { ContainerNotFoundError, Docker } from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';

describe('the logs of a container that the engine is removing', () => {
  test(`logs() rejects with ContainerNotFoundError, as it does after the removal`, async () => {
    // Arrange: between the exit of a container with AutoRemove and its
    // removal, the engine finds the container and refuses its logs.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: ({ url }, response) => {
        const isLogs = url?.startsWith('/v1.51/containers/c1/logs') === true;
        response.writeHead(isLogs ? 409 : 200, {
          'Content-Type': 'application/json',
        });
        response.end(
          JSON.stringify(
            isLogs
              ? {
                  message:
                    'can not get logs from container which is dead or marked for removal',
                }
              : { Id: 'c1', State: { Status: 'removing' } },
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
    const reading = container.logs();

    // Assert
    await assert.rejects(reading, (error: unknown) => {
      assert.ok(error instanceof ContainerNotFoundError, String(error));
      assert.equal(error.container, 'c1');
      assert.equal(error.status, 409);
      return true;
    });
  });
});
