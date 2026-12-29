import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { ClientRequest } from 'node:http';
import { Socket, connect } from 'node:net';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import { createClock } from '@sinonjs/fake-timers';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import {
  ConnectionFailedError,
  Docker,
  DockerEngineError,
  DockerError,
  UnsupportedEngineError,
} from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';
import { ENTRY, runScenario } from './testing/scenario.ts';

describe('Docker.connect() refuses an engine it cannot use', () => {
  test('a socket that does not exist is a ConnectionFailedError at once: the client waits on no clock', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const host = `unix://${join(scratch.path, 'absent.sock')}`;
    const clock = createClock();

    // Act: each wait of the client ends as soon as it starts, so the time of its clock is the sum of its waits.
    let outcome: unknown;
    const connecting = { settled: false };
    void Docker.connect({ clock, host }).then(
      () => {
        connecting.settled = true;
      },
      (error: unknown) => {
        outcome = error;
        connecting.settled = true;
      },
    );
    while (!connecting.settled) {
      await setImmediate();
      if (clock.countTimers() > 0) clock.next();
    }

    // Assert
    assert.equal(clock.now, 0, 'the client waited on its clock');
    assert.ok(outcome instanceof ConnectionFailedError);
    assert.ok(outcome instanceof DockerError);
    assert.equal(outcome.host, host);
    assert.equal(outcome.message, `Cannot connect to the engine at ${host}.`);
    assert.equal(Reflect.get(Object(outcome.cause), 'code'), 'ENOENT');
  });

  test('a socket file that a killed engine left behind is a ConnectionFailedError, after a bounded wait for a place in its queue', async (t) => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const socketPath = join(scratch.path, 'stale.sock');
    const listener = new Command(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { createServer } from 'node:net';
createServer().listen(${JSON.stringify(socketPath)}, () => console.log('listening'));`,
      ],
      { name: 'listener', env: process.env, clock: globalThis },
    );
    await using listening = await listener.start({
      stdin: 'ignore',
      stderr: 'inherit',
      ready: { line: 'listening' },
      signal: t.signal,
    });
    listening.signal('SIGKILL');
    await listening.ended;

    const clock = createClock();

    // Act: each wait of the client ends as soon as it starts, so the time of its clock is the sum of its waits.
    let outcome: unknown;
    const connecting = { settled: false };
    void Docker.connect({ clock, host: `unix://${socketPath}` }).then(
      () => {
        connecting.settled = true;
      },
      (error: unknown) => {
        outcome = error;
        connecting.settled = true;
      },
    );
    while (!connecting.settled) {
      await setImmediate();
      if (clock.countTimers() > 0) clock.next();
    }

    // Assert: the client stops when its next wait would end past 250 ms after its first connect, and a wait is at most 40 ms.
    const waited = clock.now;
    assert.ok(waited > 250 - 40, `the client waited ${waited} ms on its clock`);
    assert.ok(waited <= 250, `the client waited ${waited} ms on its clock`);
    assert.ok(outcome instanceof ConnectionFailedError);
    assert.equal(outcome.host, `unix://${socketPath}`);
    assert.equal(
      outcome.message,
      `Cannot connect to the engine at unix://${socketPath}.`,
    );
    assert.equal(Reflect.get(Object(outcome.cause), 'code'), 'ECONNREFUSED');
  });

  test('an engine with an API version below 1.44 is an UnsupportedEngineError', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.20',
    });

    // Act
    const connecting = Docker.connect({ clock: globalThis, host: engine.host });

    // Assert
    await assert.rejects(connecting, (error: unknown) => {
      assert.ok(error instanceof UnsupportedEngineError);
      assert.ok(error instanceof DockerError);
      assert.equal(error.host, engine.host);
      assert.equal(error.engineVersion, '1.20');
      assert.equal(error.minimumVersion, '1.44');
      return true;
    });
  });
});

describe('Docker.connect() to a Unix socket whose queue of connections is full', () => {
  test('connects when the engine accepts again, and the engine gets one ping', async () => {
    // Arrange: the engine stops its event loop, so it accepts no connection until the test releases it.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const socketPath = join(scratch.path, 'engine.sock');
    await using engine = await pausableEngine(socketPath);
    const fillers: Socket[] = [];
    // Node publishes each socket that net.connect() makes. Only a socket made in the async context of this test's client counts: the tests of a file run at the same time.
    const client = new AsyncLocalStorage<true>();
    let refused = false;
    const onSocket = (message: unknown) => {
      const socket: unknown = Reflect.get(Object(message), 'socket');
      if (client.getStore() !== true || !(socket instanceof Socket)) return;
      socket.once('close', (hadError) => {
        if (!hadError) return;
        refused = true;
        engine.release();
      });
    };
    subscribe('net.client.socket', onSocket);
    try {
      await engine.pause();
      const refusal = await fillQueue(socketPath, fillers);
      assert.ok(
        refusal === 'ECONNREFUSED' || refusal === 'EAGAIN',
        `the system refuses a connect to a full queue with ECONNREFUSED (macOS) or EAGAIN (Linux), not ${String(refusal)}`,
      );

      // Act: the first connect of the client that fails releases the engine.
      await using docker = await client.run(true, () =>
        Docker.connect({ clock: globalThis, host: engine.host }),
      );

      // Assert
      assert.ok(
        refused,
        'the first connect of the client found the queue full',
      );
      assert.equal(docker.apiVersion, '1.51');
      assert.deepEqual(await engine.paths(), ['/_ping']);
    } finally {
      unsubscribe('net.client.socket', onSocket);
      for (const filler of fillers) filler.destroy();
    }
  });
});

/**
 * An engine in a worker thread on `socketPath`. It answers `/_ping` with API
 * version 1.51 and closes that connection, and records the path of each
 * request. `pause()` stops its event loop on a shared flag, so it accepts no connection until
 * `release()`.
 */
async function pausableEngine(socketPath: string) {
  const paused = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const { createServer } = require('node:http');
const { parentPort, workerData } = require('node:worker_threads');
const paths = [];
const server = createServer((request, response) => {
  paths.push(request.url);
  response.writeHead(200, { 'Api-Version': '1.51', 'Content-Type': 'text/plain', Connection: 'close' });
  response.end('OK');
});
parentPort.on('message', (message) => {
  if (message === 'paths') return parentPort.postMessage(paths);
  parentPort.postMessage('paused');
  Atomics.wait(workerData.paused, 0, 0);
});
server.listen(workerData.socketPath, () => parentPort.postMessage('listening'));`,
    { eval: true, workerData: { socketPath, paused } },
  );
  await once(worker, 'message');
  const release = () => {
    Atomics.store(paused, 0, 1);
    Atomics.notify(paused, 0);
  };
  return {
    host: `unix://${socketPath}`,
    release,
    async pause(): Promise<void> {
      worker.postMessage('pause');
      await once(worker, 'message');
    },
    async paths(): Promise<unknown> {
      worker.postMessage('paths');
      const message: unknown[] = await once(worker, 'message');
      return message[0];
    },
    async [Symbol.asyncDispose](): Promise<void> {
      release();
      await worker.terminate();
    },
  };
}

/**
 * Connects to the socket in rounds of 64 until the system refuses a connect,
 * and gives the code of the refusal. Each connection that opened stays in
 * `connected`: it holds a place in the queue of the paused engine.
 */
async function fillQueue(
  socketPath: string,
  connected: Socket[],
): Promise<string | undefined> {
  for (let round = 0; round < 64; round++) {
    const outcomes = await Promise.all(
      Array.from({ length: 64 }, () => {
        const socket = connect(socketPath);
        return new Promise<string | undefined>((resolve) => {
          socket.once('connect', () => {
            connected.push(socket);
            resolve(undefined);
          });
          socket.once('error', (error) =>
            resolve(String(Reflect.get(error, 'code'))),
          );
        });
      }),
    );
    const refusal = outcomes.find((code) => code !== undefined);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}

describe('Docker.connect() negotiates the API version', () => {
  test('an engine above the highest version gets the highest version, compared by number', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using higher = await fakeEngine({
      directory: await mkdirIn(scratch.path, 'higher'),
      apiVersion: '1.99',
    });
    await using longer = await fakeEngine({
      directory: await mkdirIn(scratch.path, 'longer'),
      apiVersion: '1.100',
      answer: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('{}');
      },
    });

    // Act
    await using docker = await Docker.connect({
      clock: globalThis,
      host: higher.host,
    });
    await using other = await Docker.connect({
      clock: globalThis,
      host: longer.host,
    });
    await other.info();

    // Assert
    assert.equal(docker.apiVersion, '1.56');
    assert.equal(other.apiVersion, '1.56');
    assert.deepEqual(longer.paths, ['/_ping', '/v1.56/info']);
  });
});

describe('a request that the engine answers with an error', () => {
  test('is a DockerEngineError with the status, the method, the path and the message of the engine', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (_request, response) => {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({ message: 'the daemon is shutting down' }),
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });

    // Act
    const info = docker.info();

    // Assert
    await assert.rejects(info, (error: unknown) => {
      assert.ok(error instanceof DockerEngineError);
      assert.ok(error instanceof DockerError);
      assert.equal(error.status, 500);
      assert.deepEqual(error.request, { method: 'GET', path: '/info' });
      assert.equal(error.message, 'the daemon is shutting down');
      return true;
    });
  });

  test('whose answer is plain text, not JSON, has that text without its line end as its message', async () => {
    // Arrange: the answer of Docker Desktop's engine (API 1.51) to GET /v0.1/info.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (_request, response) => {
        response.writeHead(400, {
          'Content-Type': 'text/plain; charset=utf-8',
        });
        response.end(
          'client version 0.1 is too old. Minimum supported API version is 1.40, please upgrade your client to a newer version\n',
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });

    // Act
    const info = docker.info();

    // Assert
    await assert.rejects(info, (error: unknown) => {
      assert.ok(error instanceof DockerEngineError);
      assert.equal(error.status, 400);
      assert.equal(
        error.message,
        'client version 0.1 is too old. Minimum supported API version is 1.40, please upgrade your client to a newer version',
      );
      return true;
    });
  });
});

describe('a kept connection that the engine closes before its answer (the keep-alive race of Node)', () => {
  test('a GET goes again once, on a new connection, and resolves with the answer of that connection', async () => {
    // Arrange: the engine closes the connection that the ping left idle when the first /info comes on it, and answers each later one.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const connections: Socket[] = [];
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        connections.push(request.socket);
        if (connections.length === 1) {
          request.socket.destroy();
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ServerVersion: '28.3.0' }));
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    assert.equal(engine.openConnections, 1, 'the ping left one connection');

    // Act
    const info = await docker.info();

    // Assert
    assert.equal(info.ServerVersion, '28.3.0');
    assert.deepEqual(engine.paths, ['/_ping', '/v1.51/info', '/v1.51/info']);
    assert.notEqual(connections[0], connections[1]);
  });

  test('a POST does not go again: it is a ConnectionFailedError, as the engine may have acted on it', async () => {
    // Arrange: the engine closes the kept connection at the first create, and answers a second one with a volume.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    let creates = 0;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        creates++;
        if (creates === 1) {
          request.socket.destroy();
          return;
        }
        response.writeHead(201, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ Name: 'data', Labels: {} }));
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });

    // Act
    const created = docker.volumes.create({ Name: 'data' });

    // Assert
    await assert.rejects(created, (error: unknown) => {
      assert.ok(error instanceof ConnectionFailedError);
      assert.equal(error.host, engine.host);
      assert.equal(
        error.message,
        `Error during the connection to the engine at ${engine.host}.`,
      );
      assert.equal(Reflect.get(Object(error.cause), 'code'), 'ECONNRESET');
      return true;
    });
    assert.deepEqual(engine.paths, ['/_ping', '/v1.51/volumes/create']);
  });

  test('a GET that the signal aborts on a kept connection does not go again: Node fails the destroyed request with ECONNRESET too', async () => {
    // Arrange: the engine never answers /info. Node publishes each request that it creates and each error of a request; API 1.45 is this test's own path.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const asked = new Latch();
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.45',
      answer: () => asked.open(),
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const isInfo = (message: unknown) =>
      typeof message === 'object' &&
      message !== null &&
      'request' in message &&
      message.request instanceof ClientRequest &&
      message.request.path === '/v1.45/info';
    let created = 0;
    const failed = new Latch();
    const onCreated = (message: unknown) => {
      if (isInfo(message)) created++;
    };
    const onError = (message: unknown) => {
      if (isInfo(message)) failed.open();
    };
    subscribe('http.client.request.created', onCreated);
    subscribe('http.client.request.error', onError);
    try {
      const controller = new AbortController();
      const reason = new Error('the caller gave up');

      // Act
      const info = docker.info({ signal: controller.signal });
      await asked.wait();
      controller.abort(reason);

      // Assert: a request that goes again is created in the listener of the error, at once.
      await assert.rejects(info, (error: unknown) => error === reason);
      await failed.wait();
      await setImmediate();
      assert.equal(created, 1);
    } finally {
      unsubscribe('http.client.request.created', onCreated);
      unsubscribe('http.client.request.error', onError);
    }
  });
});

describe('a connection that the engine closes after its answer started', () => {
  test('rejects the iteration of events() with the error of Node, not with a DockerError, after the events that came', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write(
          `${JSON.stringify({ Type: 'container', Action: 'start' })}\n`,
          () => {
            request.socket.destroy();
          },
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const events = docker.events()[Symbol.asyncIterator]();

    // Act
    const first = await events.next();
    const second = events.next();

    // Assert
    assert.partialDeepStrictEqual(first.value, { Action: 'start' });
    await assert.rejects(second, (error: unknown) => {
      assert.ok(Error.isError(error));
      assert.equal(error instanceof DockerError, false);
      assert.equal(error.message, 'aborted');
      assert.equal(Reflect.get(error, 'code'), 'ECONNRESET');
      return true;
    });
  });
});

describe('the connections of a client', () => {
  test('disposal closes each connection to the engine', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('{}');
      },
    });
    const docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    await docker.info();
    assert.ok(engine.openConnections > 0, 'the idle connection stays open');

    // Act
    await docker[Symbol.asyncDispose]();

    // Assert
    await engine.allConnectionsClosed;
    assert.equal(engine.openConnections, 0);
  });

  test('a process that connects and never disposes the client still exits by itself', async (t) => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('{}');
      },
    });
    const scenario = `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ clock: globalThis, host: ${JSON.stringify(engine.host)} });
await docker.info();
console.log('connected');
`;

    // Act
    const result = await runScenario(
      scenario,
      { HOME: scratch.path },
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'connected');
    assert.deepEqual(engine.paths, ['/_ping', '/v1.51/info']);
  });
});

async function mkdirIn(parent: string, name: string): Promise<string> {
  const path = join(parent, name);
  await mkdir(path);
  return path;
}
