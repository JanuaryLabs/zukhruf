import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  ContainerNotFoundError,
  ContainerNotRunningError,
  Docker,
} from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';

describe('container.exec()', () => {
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
});
