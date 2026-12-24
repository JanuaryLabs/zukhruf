import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { type Container, ContainerNotFoundError, Docker } from './index.ts';
import {
  IMAGE,
  TEST_LABEL,
  connect,
  heldRun,
  removeLabeled,
} from './testing/engine.ts';
import { fakeEngine } from './testing/fake-engine.ts';

/** A container of alpine:3 with the label of this test run that runs `script` and exits. */
async function startScript(
  docker: Docker,
  run: string,
  script: string,
  tty = false,
) {
  const container = await docker.containers.create({
    Image: IMAGE,
    Cmd: ['sh', '-c', script],
    Tty: tty,
    Labels: { [TEST_LABEL]: run },
  });
  await container.start();
  return container;
}

describe('the logs of a container that the engine is removing', () => {
  void test.each(
    [
      ['logs()', (container: Container) => container.logs()],
      [
        'readLogs()',
        async (container: Container) => {
          for await (const _chunk of container.readLogs());
        },
      ],
      [
        'followLogs()',
        async (container: Container) => {
          for await (const _chunk of container.followLogs());
        },
      ],
    ] as const,
    ([name, read]) =>
      test(`${name} rejects with ContainerNotFoundError, as it does after the removal`, async () => {
        // Arrange: between the exit of a container with AutoRemove and its
        // removal, the engine finds the container and refuses its logs.
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        await using engine = await fakeEngine({
          directory: scratch.path,
          apiVersion: '1.51',
          answer: ({ url }, response) => {
            const isLogs =
              url?.startsWith('/v1.51/containers/c1/logs') === true;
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
        const reading = read(container);

        // Assert
        await assert.rejects(reading, (error: unknown) => {
          assert.ok(error instanceof ContainerNotFoundError, String(error));
          assert.equal(error.container, 'c1');
          assert.equal(error.status, 409);
          return true;
        });
      }),
  );
});

describe('container.logs()', () => {
  test('logs() gives stdout, stderr and output in the order of the engine, and takes tail, since and timestamps', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startScript(
        docker,
        run,
        'echo a; sleep 0.2; echo b >&2; sleep 0.2; echo c',
      );
      await container.wait({ condition: 'not-running' });

      // Act
      const all = await container.logs();
      const last = await container.logs({ tail: 1 });
      const future = await container.logs({
        since: Math.floor(Date.now() / 1000) + 3600,
      });
      const stamped = await container.logs({ timestamps: true });

      // Assert
      assert.deepEqual(all, {
        stdout: 'a\nc\n',
        stderr: 'b\n',
        output: 'a\nb\nc\n',
      });
      assert.equal(last.output, 'c\n');
      assert.equal(future.output, '');
      assert.match(
        stamped.stdout,
        /^\d{4}-\d\d-\d\dT\S+Z a\n\d{4}-\d\d-\d\dT\S+Z c\n$/,
      );
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('the logs of a container with a TTY are all stdout', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startScript(docker, run, 'echo err >&2', true);
      await container.wait({ condition: 'not-running' });

      // Act
      const logs = await container.logs();

      // Assert
      assert.equal(logs.stderr, '');
      assert.match(logs.stdout, /err/);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('container.readLogs()', () => {
  test('the iteration gives both streams in the order of the engine and ends while the container runs', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startScript(
        docker,
        run,
        'echo a; sleep 0.2; echo b >&2; sleep 0.2; echo c; sleep 300',
      );
      // The engine has all three lines once it followed the last one.
      for await (const { data } of container.followLogs({ signal: t.signal })) {
        if (new TextDecoder().decode(data).includes('c')) break;
      }

      // Act
      const chunks = await Array.fromAsync(
        container.readLogs({ signal: t.signal }),
        ({ stream, data }) => ({
          stream,
          text: new TextDecoder().decode(data),
        }),
      );

      // Assert
      assert.deepEqual(chunks, [
        { stream: 'stdout', text: 'a\n' },
        { stream: 'stderr', text: 'b\n' },
        { stream: 'stdout', text: 'c\n' },
      ]);
      assert.equal((await container.inspect()).State?.Status, 'running');
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an output of 3 MB in one line comes whole', async (t) => {
    // Arrange: one long line, so a frame spans the reads of the connection.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startScript(docker, run, 'seq -s , 1 500000');
      await container.wait({ condition: 'not-running' });
      const written = Buffer.from(
        `${Array.from({ length: 500_000 }, (_, index) => index + 1).join(',')}\n`,
      );

      // Act
      const pieces = await Array.fromAsync(
        container.readLogs({ signal: t.signal }),
        ({ data }) => data,
      );

      // Assert
      const read = Buffer.concat(pieces);
      assert.equal(read.byteLength, written.byteLength);
      assert.ok(read.equals(written), 'the bytes differ from the output');
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an abort of the signal in the middle of the output rejects the iteration with its reason', async (t) => {
    // Arrange: 3 MB, so the output is not all received at the abort.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startScript(docker, run, 'seq 1 500000');
      await container.wait({ condition: 'not-running' });
      const controller = new AbortController();
      const reason = new Error('the caller stopped reading');

      // Act
      const reading = (async () => {
        for await (const _chunk of container.readLogs({
          signal: controller.signal,
        })) {
          controller.abort(reason);
        }
      })();

      // Assert
      await assert.rejects(reading, (error: unknown) => error === reason);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('the logs of a container that does not exist reject with ContainerNotFoundError', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startScript(docker, run, 'true');
      await container.remove({ force: true });

      // Act
      const reading = (async () => {
        for await (const _chunk of container.readLogs({ signal: t.signal }));
      })();

      // Assert
      await assert.rejects(reading, (error: unknown) => {
        assert.ok(error instanceof ContainerNotFoundError, String(error));
        assert.equal(error.container, container.id);
        assert.equal(error.status, 404);
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('container.followLogs()', () => {
  test('the iteration gives the chunks as the container writes them and ends when the container stops', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      // The container writes second only after the test read first.
      const container = await startScript(
        docker,
        run,
        'mkfifo /tmp/go; echo first; cat /tmp/go >/dev/null; echo second >&2',
      );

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
      assert.equal((await container.inspect()).State?.Status, 'exited');
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an abort of the signal rejects the iteration with its reason', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startScript(docker, run, 'echo first; sleep 300');
      const controller = new AbortController();
      const reason = new Error('the caller stopped reading');
      const logs = container.followLogs({ signal: controller.signal });
      const chunks = logs[Symbol.asyncIterator]();
      await chunks.next();

      // Act
      controller.abort(reason);
      const next = chunks.next();

      // Assert
      await assert.rejects(next, (error: unknown) => error === reason);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('docker.events()', () => {
  test('the events give the start of a container that a filter selects, and an abort rejects the iteration with its reason', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const controller = new AbortController();
    const reason = new Error('the caller stopped reading');
    try {
      // since: the events from one second before, so a start that comes
      // before the request of the events reaches the engine still counts.
      const stream = docker.events({
        since: Math.floor(Date.now() / 1000) - 1,
        filters: { label: [`${TEST_LABEL}=${run}`], event: ['start'] },
        signal: controller.signal,
      });
      const events = stream[Symbol.asyncIterator]();
      const container = await startScript(docker, run, 'sleep 300');

      // Act
      const started = await events.next();
      controller.abort(reason);
      const next = events.next();

      // Assert
      assert.equal(started.done, false);
      assert.equal(started.value?.Action, 'start');
      assert.equal(started.value?.Actor?.ID, container.id);
      assert.equal(started.value?.Actor?.Attributes?.[TEST_LABEL], run);
      await assert.rejects(next, (error: unknown) => error === reason);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});
