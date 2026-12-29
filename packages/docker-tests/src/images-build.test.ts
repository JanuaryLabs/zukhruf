import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { BuildFailedError, Docker, DockerEngineError } from '@zukhruf/docker';

/** A small base at a pinned tag. Each build names linux/amd64, so the base is pulled for it, as ADR 0016 says the caller does. */
const BASE = 'alpine:3.20.3';
const PLATFORM = 'linux/amd64';

/**
 * Pulls each time: on the containerd image store, an inspect with a platform
 * answers for each platform of the index, also one whose content is not on
 * the engine, so it is no presence check.
 */
async function connect(signal: AbortSignal): Promise<Docker> {
  const docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
    signal,
  });
  await docker.images.pull(BASE, { platform: PLATFORM, signal });
  return docker;
}

describe('docker.images.build()', () => {
  test('a RUN that fails rejects with BuildFailedError, with the name of its step and the last 64 KiB of its output, and tags no image', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const run = randomUUID();
    const name = `zukhruf-test-${run}:failed`;
    const command = `head -c 70000 /dev/zero | tr '\\0' x; echo; echo end-${run}; exit 3`;
    try {
      // Act
      const building = docker.images.build(
        {
          files: [
            { path: 'Dockerfile', data: `FROM ${BASE}\nRUN ${command}\n` },
          ],
        },
        { t: name, platform: PLATFORM },
      );

      // Assert
      await assert.rejects(building, (error) => {
        assert.ok(error instanceof BuildFailedError);
        assert.ok(error instanceof DockerEngineError);
        assert.equal(error.status, undefined);
        assert.deepEqual(error.request, { method: 'POST', path: '/build' });
        assert.equal(error.vertex, `[2/2] RUN ${command}`);
        assert.ok(
          error.output.endsWith(`end-${run}\n`),
          error.output.slice(-200),
        );
        assert.ok(Buffer.byteLength(error.output) <= 64 * 1024);
        assert.ok(Buffer.byteLength(error.output) > 60 * 1024);
        assert.match(error.output, /^x+\n/);
        return true;
      });
      assert.equal(await docker.images.inspect(name), undefined);
    } finally {
      await docker.images.remove(name, { force: true });
    }
  });
});
