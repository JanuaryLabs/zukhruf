import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  ContainerNotFoundError,
  ContainerNotRunningError,
  Docker,
} from './index.ts';
import { IMAGE, connect, containerBody } from './testing/engine.ts';
import { fakeEngine } from './testing/fake-engine.ts';

describe('container.exec()', () => {
  test('stdin reaches the command, and the end of the input ends it: cat gives the input back', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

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
  });

  test('a character whose bytes come in two writes, with stderr between them, is one character in stdout and output', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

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
  });

  test('exec() of a stopped container is a ContainerNotRunningError with the state exited, and of a paused one with the state paused', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    // Without AutoRemove, which removes the container when it stops.
    await using stopped = await docker.containers.create(
      await containerBody(t.signal, { HostConfig: { AutoRemove: false } }),
    );
    await stopped.start();
    await stopped.stop({ t: 0 });
    await using paused = await docker.containers.create(
      await containerBody(t.signal),
    );
    await paused.start();
    await paused.pause();

    // Act
    const [onStopped, onPaused] = await Promise.allSettled([
      stopped.exec({ Cmd: ['true'] }),
      paused.exec({ Cmd: ['true'] }),
    ]);

    // Assert
    assert.equal(onStopped.status, 'rejected');
    const fromStopped: unknown = onStopped.reason;
    assert.ok(fromStopped instanceof ContainerNotRunningError);
    assert.equal(fromStopped.container, stopped.id);
    assert.equal(fromStopped.state, 'exited');
    assert.equal(fromStopped.status, 409);
    assert.equal(onPaused.status, 'rejected');
    const fromPaused: unknown = onPaused.reason;
    assert.ok(fromPaused instanceof ContainerNotRunningError);
    assert.equal(fromPaused.container, paused.id);
    assert.equal(fromPaused.state, 'paused');
  });

  // Moby answers 409 when the container stopped before the start, and 404
  // once it dropped the exec with its container (measured on Moby 29.9.3,
  // #7344).
  test(`a 404 of the exec start, for a container that stopped after the exec create, is a ContainerNotRunningError with the state of an inspect`, async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const json = (code: number, body: unknown) => {
          response.writeHead(code, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        const path = new URL(request.url ?? '', 'http://engine').pathname;
        if (request.method === 'GET' && path === '/v1.51/containers/c1/json') {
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
      assert.ok(error instanceof ContainerNotRunningError);
      assert.equal(error.container, 'c1');
      assert.equal(error.state, 'exited');
      assert.equal(error.status, 404);
      assert.deepEqual(error.request, {
        method: 'POST',
        path: '/exec/e1/start',
      });
      return true;
    });
  });

  // Moby can also take the start, upgrade the connection and then refuse the
  // exec inside its output: postContainerExecStart writes the error and
  // '\r\n' to standard output, and the exec ends with exit code 128 and no
  // process (measured on Moby 29.9.3, #7344).
  test(`an exec start that the engine refuses in its output is a ContainerNotRunningError with the state of an inspect`, async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      hijack: (_request, socket) => {
        const text = Buffer.from(
          'FailedPrecondition: container c1 init process is not running: failed precondition\r\n',
        );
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
        const route = `${String(request.method)} ${path}`;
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
  });

  test('the exit code of an exec whose container is removed after its output ends is a ContainerNotFoundError', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    let containerInspects = 0;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      hijack: (_request, socket) => {
        socket.end();
      },
      answer: (request, response) => {
        const json = (code: number, body: unknown) => {
          response.writeHead(code, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        const path = new URL(request.url ?? '', 'http://engine').pathname;
        const route = `${String(request.method)} ${path}`;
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
        const route = `${String(request.method)} ${path}`;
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

  test('exec() of a removed container is a ContainerNotFoundError with its ID', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
    await container.remove({ force: true });

    // Act
    const executing = container.exec({ Cmd: ['true'] });

    // Assert
    await assert.rejects(executing, (error: unknown) => {
      assert.ok(error instanceof ContainerNotFoundError);
      assert.equal(error.container, container.id);
      return true;
    });
  });
});

describe('container.spawn()', () => {
  test('an empty write does not end the input, and close() ends it', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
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
  });

  test('an iteration that ends early and an exit code that no one reads cause no unhandled rejection', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    try {
      await using container = await docker.containers.create(
        await containerBody(t.signal),
      );
      await container.start();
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
    }
  });

  test('an abort of the signal rejects the iteration with its reason', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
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
  });
});
