import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { ContainerNotFoundError, Docker } from './index.ts';
import { IMAGE, connect, containerBody } from './testing/engine.ts';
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

describe('container.logs()', () => {
  test('logs() gives stdout and stderr apart, and takes tail, since and timestamps', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal, {
        Cmd: ['sh', '-c', 'echo a; echo b >&2; echo c; exec sleep 300'],
      }),
    );
    await container.start();
    // The container runs on, so AutoRemove keeps its logs until the test read them.
    let written = 0;
    for await (const { data } of container.followLogs({ signal: t.signal })) {
      written += data.byteLength;
      if (written === 'a\nb\nc\n'.length) break;
    }

    // Act
    const all = await container.logs();
    const last = await container.logs({ tail: 1 });
    const future = await container.logs({
      since: Math.floor(Date.now() / 1000) + 3600,
    });
    const stamped = await container.logs({ timestamps: true });

    // Assert
    assert.equal(all.stdout, 'a\nc\n');
    assert.equal(all.stderr, 'b\n');
    // The engine reads the two streams apart, so it can log b after c (#5795).
    assert.match(last.output, /^[bc]\n$/);
    assert.equal(future.output, '');
    assert.match(
      stamped.stdout,
      /^\d{4}-\d\d-\d\dT\S+Z a\n\d{4}-\d\d-\d\dT\S+Z c\n$/,
    );
  });
});

describe('container.followLogs()', () => {
  test('the iteration gives the chunks as the container writes them and ends when the container stops', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    // The container writes second only after the test read first.
    await using container = await docker.containers.create(
      await containerBody(t.signal, {
        Cmd: [
          'sh',
          '-c',
          'mkfifo /tmp/go; echo first; cat /tmp/go >/dev/null; echo second >&2',
        ],
      }),
    );
    await container.start();

    // Act
    const chunks: { stream: string; text: string }[] = [];
    for await (const { stream, data } of container.followLogs({
      signal: t.signal,
    })) {
      chunks.push({ stream, text: new TextDecoder().decode(data) });
      if (chunks.length === 1) {
        await container.exec({ Cmd: ['sh', '-c', 'echo > /tmp/go'] });
      }
    }

    // Assert
    assert.deepEqual(chunks, [
      { stream: 'stdout', text: 'first\n' },
      { stream: 'stderr', text: 'second\n' },
    ]);
  });
});
