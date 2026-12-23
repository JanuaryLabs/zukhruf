import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  ContainerNotFoundError,
  ContainerNotRunningError,
  Docker,
  type EngineApi,
  type ExecResult,
  IncompleteOutputError,
} from './index.ts';
import {
  IMAGE,
  TEST_LABEL,
  connect,
  heldRun,
  removeLabeled,
} from './testing/engine.ts';
import { fakeEngine } from './testing/fake-engine.ts';

/** A started container of alpine:3 with the label of this test run, that sleeps. */
async function startSleeper(docker: Docker, run: string) {
  const container = await docker.containers.create({
    Image: IMAGE,
    Cmd: ['sleep', '300'],
    Labels: { [TEST_LABEL]: run },
  });
  await container.start();
  return container;
}

/**
 * The result, or an IncompleteOutputError with its exit code: the engine can
 * close the connection while the input is still being written (ADR 0012).
 * Each other rejection fails.
 */
function assertResultOrIncomplete(
  settled: PromiseSettledResult<ExecResult>,
  expected: ExecResult,
): void {
  if (
    settled.status === 'rejected' &&
    settled.reason instanceof IncompleteOutputError
  ) {
    assert.equal(settled.reason.exitCode, expected.exitCode);
    return;
  }
  assert.deepEqual(settled, { status: 'fulfilled', value: expected });
}

describe('container.exec()', () => {
  test('stdin reaches the command, and the end of the input ends it: cat gives the input back', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);

      // Act
      const result = await container.exec(
        { Cmd: ['cat'] },
        { stdin: 'hello\n', signal: t.signal },
      );

      // Assert
      assert.deepEqual(result, {
        exitCode: 0,
        stdout: 'hello\n',
        stderr: '',
        output: 'hello\n',
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a command that does not read all of its input gives its result, or an IncompleteOutputError with its exit code, and never an error of the socket: true and head -c1 with 10 MB of stdin', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const stdin = new Uint8Array(10 * 1024 * 1024).fill(0x61);

      // Act
      const [ignored, first] = await Promise.allSettled([
        container.exec({ Cmd: ['true'] }, { stdin, signal: t.signal }),
        container.exec({ Cmd: ['head', '-c1'] }, { stdin, signal: t.signal }),
      ]);

      // Assert
      assertResultOrIncomplete(ignored, {
        exitCode: 0,
        stdout: '',
        stderr: '',
        output: '',
      });
      assertResultOrIncomplete(first, {
        exitCode: 0,
        stdout: 'a',
        stderr: '',
        output: 'a',
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test(
    'stdout and stderr come apart and in the order of the engine in output, and a non-zero exit code is data',
    { todo: '#5795' },
    async (t) => {
      // Arrange
      await using docker = await connect(IMAGE, t.signal);
      const run = await heldRun(t.signal);
      try {
        const container = await startSleeper(docker, run);

        // Act
        const result = await container.exec({
          Cmd: [
            'sh',
            '-c',
            'echo a; sleep 0.2; echo b >&2; sleep 0.2; echo c; exit 3',
          ],
        });

        // Assert
        assert.deepEqual(result, {
          exitCode: 3,
          stdout: 'a\nc\n',
          stderr: 'b\n',
          output: 'a\nb\nc\n',
        });
      } finally {
        await removeLabeled(docker, run);
      }
    },
  );

  test('a character whose bytes come in two writes, with stderr between them, is one character in stdout and output', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);

      // Act: the two bytes of 'é', with a pause between them.
      const result = await container.exec({
        Cmd: [
          'sh',
          '-c',
          "printf '\\303'; sleep 0.3; echo x >&2; sleep 0.3; printf '\\251'",
        ],
      });

      // Assert
      assert.equal(result.stdout, 'é');
      assert.equal(result.stderr, 'x\n');
      assert.equal(result.output, 'x\né');
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('1 MB of output arrives byte for byte', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      await container.exec({
        Cmd: ['sh', '-c', 'head -c 1048576 /dev/urandom > /tmp/data'],
      });
      const expected = (
        await container.exec({ Cmd: ['sha256sum', '/tmp/data'] })
      ).stdout.split(' ')[0];

      // Act
      const cat = await container.spawn({ Cmd: ['cat', '/tmp/data'] });
      const hash = createHash('sha256');
      let length = 0;
      for await (const { stream, data } of cat) {
        assert.equal(stream, 'stdout');
        hash.update(data);
        length += data.byteLength;
      }

      // Assert
      assert.equal(length, 1_048_576);
      assert.equal(hash.digest('hex'), expected);
      assert.equal(await cat.exitCode, 0);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('with a TTY, each chunk is stdout', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);

      // Act
      const shell = await container.spawn({
        Cmd: ['sh', '-c', 'echo out; echo err >&2'],
        Tty: true,
      });
      const streams = new Set<string>();
      let text = '';
      for await (const { stream, data } of shell) {
        streams.add(stream);
        text += new TextDecoder().decode(data);
      }

      // Assert
      assert.deepEqual([...streams], ['stdout']);
      assert.match(text, /out/);
      assert.match(text, /err/);
      assert.equal(await shell.exitCode, 0);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a signal cancels the wait of exec() with its reason, and the command still runs to its end', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const controller = new AbortController();
      const reason = new Error('the caller stopped waiting');
      const events = await docker.watch({
        filters: {
          container: [container.id],
          event: ['exec_create', 'exec_die'],
        },
        signal: t.signal,
      });
      try {
        // A FIFO blocks its writer until a reader opens it, and its reader
        // until a writer opens it: the cat of started ends when the command
        // runs, and the command waits at its cat of release until the test
        // writes, so the abort comes while the command runs.
        await container.exec({
          Cmd: ['mkfifo', '/tmp/started', '/tmp/release'],
        });

        // Act
        const executing = container.exec(
          {
            Cmd: [
              'sh',
              '-c',
              'echo started > /tmp/started; cat /tmp/release; touch /tmp/done',
            ],
          },
          { signal: controller.signal },
        );
        const started = await container.exec({ Cmd: ['cat', '/tmp/started'] });
        assert.equal(started.stdout, 'started\n');
        controller.abort(reason);
        const rejected = assert.rejects(
          executing,
          (error: unknown) => error === reason,
        );
        await container.exec({ Cmd: ['sh', '-c', 'echo > /tmp/release'] });

        // Assert
        await rejected;
        // The Action of exec_create carries the command; exec_die only the execID.
        let execID: string | undefined;
        await events.find((event: EngineApi.EventMessage) => {
          const id = event.Actor?.Attributes?.execID;
          if (event.Action?.startsWith('exec_create') === true) {
            if (event.Action.includes('touch /tmp/done')) execID = id;
            return false;
          }
          return execID !== undefined && id === execID;
        });
        const done = await container.exec({
          Cmd: ['test', '-f', '/tmp/done'],
        });
        assert.equal(done.exitCode, 0);
      } finally {
        events.destroy();
      }
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('exec() of a stopped container is a ContainerNotRunningError with the state exited, and of a paused one with the state paused', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const stopped = await startSleeper(docker, run);
      await stopped.stop({ t: 0 });
      const paused = await startSleeper(docker, run);
      await paused.pause();

      // Act
      const [onStopped, onPaused] = await Promise.allSettled([
        stopped.exec({ Cmd: ['true'] }),
        paused.exec({ Cmd: ['true'] }),
      ]);

      // Assert
      assert.equal(onStopped.status, 'rejected');
      await assert.rejects(
        Promise.reject(onStopped.reason),
        (error: unknown) => {
          assert.ok(error instanceof ContainerNotRunningError);
          assert.equal(error.container, stopped.id);
          assert.equal(error.state, 'exited');
          assert.equal(error.status, 409);
          return true;
        },
      );
      assert.equal(onPaused.status, 'rejected');
      await assert.rejects(
        Promise.reject(onPaused.reason),
        (error: unknown) => {
          assert.ok(error instanceof ContainerNotRunningError);
          assert.equal(error.container, paused.id);
          assert.equal(error.state, 'paused');
          return true;
        },
      );
    } finally {
      await removeLabeled(docker, run);
    }
  });

  // Moby answers 409 when the container stopped before the start, and 404
  // once it dropped the exec with its container (measured on Moby 29.9.3,
  // #7344).
  void test.each(
    [
      { status: 409, message: 'container c1 is not running' },
      { status: 404, message: 'No such exec instance: e1' },
    ],
    ({ status, message }) =>
      test(`a ${status} of the exec start, for a container that stopped after the exec create, is a ContainerNotRunningError with the state of an inspect`, async () => {
        // Arrange
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        await using engine = await fakeEngine({
          directory: scratch.path,
          apiVersion: '1.51',
          answer: (request, response) => {
            const json = (code: number, body: unknown) => {
              response.writeHead(code, { 'Content-Type': 'application/json' });
              response.end(JSON.stringify(body));
            };
            const path = new URL(request.url ?? '', 'http://engine').pathname;
            if (
              request.method === 'GET' &&
              path === '/v1.51/containers/c1/json'
            ) {
              json(200, { Id: 'c1', State: { Status: 'exited' } });
            } else if (
              request.method === 'POST' &&
              path === '/v1.51/containers/c1/exec'
            ) {
              json(201, { Id: 'e1' });
            } else if (
              request.method === 'POST' &&
              path === '/v1.51/exec/e1/start'
            ) {
              json(status, { message });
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
        const executing = container.exec({ Cmd: ['true'] });

        // Assert
        await assert.rejects(executing, (error: unknown) => {
          assert.ok(error instanceof ContainerNotRunningError);
          assert.equal(error.container, 'c1');
          assert.equal(error.state, 'exited');
          assert.equal(error.status, status);
          assert.deepEqual(error.request, {
            method: 'POST',
            path: '/exec/e1/start',
          });
          return true;
        });
      }),
  );

  // Moby can also take the start, upgrade the connection and then refuse the
  // exec inside its output: postContainerExecStart writes the error and
  // '\r\n' to standard output, and the exec ends with exit code 128 and no
  // process (measured on Moby 29.9.3, #7344).
  void test.each(
    [
      'FailedPrecondition: container c1 init process is not running: failed precondition',
      'cannot exec in a stopped state',
    ],
    (refusal) =>
      test(`an exec start that the engine refuses in its output with '${refusal}' is a ContainerNotRunningError with the state of an inspect`, async () => {
        // Arrange
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        await using engine = await fakeEngine({
          directory: scratch.path,
          apiVersion: '1.51',
          hijack: (_request, socket) => {
            const text = Buffer.from(`${refusal}\r\n`);
            const header = Buffer.alloc(8);
            header[0] = 1;
            header.writeUInt32BE(text.byteLength, 4);
            socket.end(Buffer.concat([header, text]));
          },
          answer: (request, response) => {
            const json = (code: number, body: unknown) => {
              response.writeHead(code, { 'Content-Type': 'application/json' });
              response.end(JSON.stringify(body));
            };
            const path = new URL(request.url ?? '', 'http://engine').pathname;
            const route = `${request.method} ${path}`;
            if (route === 'GET /v1.51/containers/c1/json') {
              json(200, { Id: 'c1', State: { Status: 'exited' } });
            } else if (route === 'POST /v1.51/containers/c1/exec') {
              json(201, { Id: 'e1' });
            } else if (route === 'GET /v1.51/exec/e1/json') {
              json(200, { Running: false, ExitCode: 128, Pid: 0 });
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
        const executing = container.exec({ Cmd: ['true'] });

        // Assert
        await assert.rejects(executing, (error: unknown) => {
          assert.ok(error instanceof ContainerNotRunningError);
          assert.equal(error.container, 'c1');
          assert.equal(error.state, 'exited');
          assert.equal(error.status, 101);
          assert.deepEqual(error.request, {
            method: 'POST',
            path: '/exec/e1/start',
          });
          return true;
        });
      }),
  );

  test('an exec start that the engine refuses in its output, for a container that is gone, is a ContainerNotFoundError', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    let containerInspects = 0;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      hijack: (_request, socket) => {
        const text = Buffer.from('cannot exec in a stopped state\r\n');
        const header = Buffer.alloc(8);
        header[0] = 1;
        header.writeUInt32BE(text.byteLength, 4);
        socket.end(Buffer.concat([header, text]));
      },
      answer: (request, response) => {
        const json = (code: number, body: unknown) => {
          response.writeHead(code, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        const path = new URL(request.url ?? '', 'http://engine').pathname;
        const route = `${request.method} ${path}`;
        if (route === 'GET /v1.51/containers/c1/json') {
          containerInspects++;
          if (containerInspects === 1) {
            json(200, { Id: 'c1', State: { Status: 'running' } });
          } else {
            json(404, { message: 'No such container: c1' });
          }
        } else if (route === 'POST /v1.51/containers/c1/exec') {
          json(201, { Id: 'e1' });
        } else if (route === 'GET /v1.51/exec/e1/json') {
          json(200, { Running: false, ExitCode: 128, Pid: 0 });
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
    const executing = container.exec({ Cmd: ['true'] });

    // Assert
    await assert.rejects(executing, (error: unknown) => {
      assert.ok(error instanceof ContainerNotFoundError);
      assert.equal(error.container, 'c1');
      return true;
    });
  });

  test('the exit code of an exec whose container is removed after its output ends is a ContainerNotFoundError', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    let containerInspects = 0;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      hijack: (_request, socket) => socket.end(),
      answer: (request, response) => {
        const json = (code: number, body: unknown) => {
          response.writeHead(code, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        const path = new URL(request.url ?? '', 'http://engine').pathname;
        const route = `${request.method} ${path}`;
        if (route === 'GET /v1.51/containers/c1/json') {
          containerInspects++;
          if (containerInspects === 1) {
            json(200, { Id: 'c1', State: { Status: 'running' } });
          } else {
            json(404, { message: 'No such container: c1' });
          }
        } else if (route === 'POST /v1.51/containers/c1/exec') {
          json(201, { Id: 'e1' });
        } else if (route === 'GET /v1.51/exec/e1/json') {
          json(404, { message: 'No such exec instance: e1' });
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
    const executing = container.exec({ Cmd: ['true'] });

    // Assert
    await assert.rejects(executing, (error: unknown) => {
      assert.ok(error instanceof ContainerNotFoundError);
      assert.equal(error.container, 'c1');
      return true;
    });
  });

  // Moby gives exit code 128 and no process for each error of the runtime that
  // it does not know, so only the state of the container tells a refusal.
  test('an exec that ended with exit code 128 and no process in a container that runs gives exit code 128 and its output', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      hijack: (_request, socket) => {
        const text = Buffer.from('OCI runtime exec failed: unknown\r\n');
        const header = Buffer.alloc(8);
        header[0] = 1;
        header.writeUInt32BE(text.byteLength, 4);
        socket.end(Buffer.concat([header, text]));
      },
      answer: (request, response) => {
        const json = (code: number, body: unknown) => {
          response.writeHead(code, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        const path = new URL(request.url ?? '', 'http://engine').pathname;
        const route = `${request.method} ${path}`;
        if (route === 'GET /v1.51/containers/c1/json') {
          json(200, { Id: 'c1', State: { Status: 'running' } });
        } else if (route === 'POST /v1.51/containers/c1/exec') {
          json(201, { Id: 'e1' });
        } else if (route === 'GET /v1.51/exec/e1/json') {
          json(200, { Running: false, ExitCode: 128, Pid: 0 });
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
    const result = await container.exec({ Cmd: ['true'] });

    // Assert
    assert.deepEqual(result, {
      exitCode: 128,
      stdout: 'OCI runtime exec failed: unknown\r\n',
      stderr: '',
      output: 'OCI runtime exec failed: unknown\r\n',
    });
  });

  // The refusal costs an inspect of the container only for an exec that ended
  // with exit code 128 and never had a process. A command that Moby does not
  // find ends with exit code 127 and no process.
  void test.each(
    [
      { exitCode: 0, pid: 4242 },
      { exitCode: 128, pid: 4242 },
      { exitCode: 127, pid: 0 },
    ],
    ({ exitCode, pid }) =>
      test(`an exec that ended with exit code ${exitCode} and the process ID ${pid} gives that code, with no inspect of its container`, async () => {
        // Arrange
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        let containerInspects = 0;
        await using engine = await fakeEngine({
          directory: scratch.path,
          apiVersion: '1.51',
          hijack: (_request, socket) => socket.end(),
          answer: (request, response) => {
            const json = (code: number, body: unknown) => {
              response.writeHead(code, { 'Content-Type': 'application/json' });
              response.end(JSON.stringify(body));
            };
            const path = new URL(request.url ?? '', 'http://engine').pathname;
            const route = `${request.method} ${path}`;
            if (route === 'GET /v1.51/containers/c1/json') {
              containerInspects++;
              json(200, { Id: 'c1', State: { Status: 'running' } });
            } else if (route === 'POST /v1.51/containers/c1/exec') {
              json(201, { Id: 'e1' });
            } else if (route === 'GET /v1.51/exec/e1/json') {
              json(200, { Running: false, ExitCode: exitCode, Pid: pid });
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
        const inspectsBefore = containerInspects;

        // Act
        const result = await container.exec({ Cmd: ['true'] });

        // Assert
        assert.deepEqual(result, {
          exitCode,
          stdout: '',
          stderr: '',
          output: '',
        });
        assert.equal(containerInspects, inspectsBefore);
      }),
  );

  test('exec() of a removed container is a ContainerNotFoundError with its ID', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      await container.remove({ force: true });

      // Act
      const executing = container.exec({ Cmd: ['true'] });

      // Assert
      await assert.rejects(executing, (error: unknown) => {
        assert.ok(error instanceof ContainerNotFoundError);
        assert.equal(error.container, container.id);
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

describe('container.spawn()', () => {
  test('an empty write does not end the input, and close() ends it', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const cat = await container.spawn({ Cmd: ['cat'] }, { stdin: true });
      assert.ok(cat.stdin);
      const input = cat.stdin.getWriter();
      let ended = false;
      const collecting = cat.collect().finally(() => {
        ended = true;
      });

      // Act: a second cat starts after the empty write, and it ends because its input ends.
      await input.write(new Uint8Array(0));
      const other = await container.spawn({ Cmd: ['cat'] }, { stdin: true });
      await other.stdin?.close();
      await other.collect();
      assert.equal(ended, false, 'The empty write must not end the input');
      await input.write(new TextEncoder().encode('hi\n'));
      await input.close();
      const result = await collecting;

      // Assert
      assert.deepEqual(result, {
        exitCode: 0,
        stdout: 'hi\n',
        stderr: '',
        output: 'hi\n',
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a command that writes faster than the caller reads waits for the caller', async (t) => {
    // Arrange: each command writes 1000 blocks of 64 KB and records each block in a file by a rename, so a read never finds it empty.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const write = (progress: string) =>
        container.spawn({
          Cmd: [
            'sh',
            '-c',
            `i=0; while [ $i -lt 1000 ]; do head -c 65536 /dev/zero; i=$((i+1)); echo $i > ${progress}.tmp; mv ${progress}.tmp ${progress}; done`,
          ],
        });
      const writer = await write('/tmp/progress');
      const chunks = writer[Symbol.asyncIterator]();

      // Act: the same command starts later, and its caller reads all of it, so the first command had the time to write each block.
      await chunks.next();
      let read = 0;
      for await (const { data } of await write('/tmp/read'))
        read += data.byteLength;
      const progress = await container.exec({ Cmd: ['cat', '/tmp/progress'] });
      await chunks.return?.();

      // Assert
      assert.equal(read, 1000 * 65536);
      assert.equal(progress.exitCode, 0, progress.stderr);
      const written = Number(progress.stdout.trim());
      assert.ok(written >= 1 && written < 200, `${written} blocks written`);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a second iteration of a container process rejects', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const echo = await container.spawn({ Cmd: ['echo', 'once'] });
      let first = '';
      for await (const { data } of echo)
        first += new TextDecoder().decode(data);

      // Act
      const again = (async () => {
        for await (const _chunk of echo) assert.fail('a chunk came twice');
      })();

      // Assert
      assert.equal(first, 'once\n');
      await assert.rejects(again, /once/);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an iteration that ends early and an exit code that no one reads cause no unhandled rejection', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      const container = await startSleeper(docker, run);
      await using caller = await connect(IMAGE, t.signal);
      const shell = await (
        await caller.containers.find(container.id)
      )?.spawn({ Cmd: ['sh', '-c', 'echo first; sleep 300'] });
      assert.ok(shell);

      // Act: the disposal resolves when each connection of the caller closed, and Node reports an unhandled rejection before the next turn.
      for await (const _chunk of shell) break;
      await caller[Symbol.asyncDispose]();
      await setImmediate();

      // Assert
      assert.deepEqual(unhandled, []);
      await assert.rejects(
        shell.exitCode,
        /The iteration ended before the output ended/,
      );
    } finally {
      process.off('unhandledRejection', record);
      await removeLabeled(docker, run);
    }
  });

  test('an abort of the signal rejects the iteration with its reason', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const controller = new AbortController();
      const reason = new Error('the caller stopped reading');
      const shell = await container.spawn(
        { Cmd: ['sh', '-c', 'echo first; sleep 300'] },
        { signal: controller.signal },
      );
      const chunks = shell[Symbol.asyncIterator]();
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

describe('execProcess.inspect()', () => {
  test('a command that runs is running, with its process ID and no exit code', async (t) => {
    // Arrange: the first output proves that the process started; the answer of the start does not.
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const shell = await container.spawn({
        Cmd: ['sh', '-c', 'echo started; sleep 300'],
      });
      await shell[Symbol.asyncIterator]().next();

      // Act
      const inspect = await shell.inspect();

      // Assert
      assert.equal(inspect.ID, shell.id);
      assert.equal(inspect.Running, true);
      assert.ok(inspect.Pid > 0, `pid ${inspect.Pid}`);
      assert.equal(inspect.ExitCode, null);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a command that ended is not running, and has its exit code', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const shell = await container.spawn({ Cmd: ['sh', '-c', 'exit 3'] });
      await shell.collect();

      // Act
      const inspect = await shell.inspect();

      // Assert
      assert.equal(inspect.Running, false);
      assert.equal(inspect.ExitCode, 3);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an aborted signal rejects with its reason', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const sleep = await container.spawn({ Cmd: ['sleep', '300'] });
      const reason = new Error('the caller stopped waiting');

      // Act
      const inspecting = sleep.inspect({ signal: AbortSignal.abort(reason) });

      // Assert
      await assert.rejects(inspecting, (error: unknown) => error === reason);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('the exec of a removed container is a ContainerNotFoundError with its ID', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await startSleeper(docker, run);
      const sleep = await container.spawn({ Cmd: ['sleep', '300'] });
      await container.remove({ force: true });

      // Act
      const inspecting = sleep.inspect();

      // Assert
      await assert.rejects(inspecting, (error: unknown) => {
        assert.ok(error instanceof ContainerNotFoundError);
        assert.equal(error.container, container.id);
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });
});
