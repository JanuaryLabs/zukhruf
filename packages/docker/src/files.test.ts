import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { packTar } from 'modern-tar';

import { TemporaryFiles } from '@zukhruf/fs';

import {
  ContainerNotFoundError,
  Docker,
  DockerEngineError,
  DockerError,
} from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';
import { ENTRY, runScenario } from './testing/scenario.ts';

describe('the files of a container', () => {
  test('readFile() gives the bytes of the file in a process that replaced the global Response with a class whose bytes() fails', async (t) => {
    // Arrange: a web framework replaces the global of its whole process, so the read runs in its own.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const archive = await packTar([
      {
        header: { name: 'run.sh', type: 'file', size: 10 },
        body: '#!/bin/sh\n',
      },
    ]);
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url === '/v1.51/containers/c1/json') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: 'c1' }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/x-tar' });
        response.end(archive);
      },
    });

    // Act
    const result = await runScenario(
      `import { Docker } from ${JSON.stringify(ENTRY)};
globalThis.Response = class extends Response {
  bytes() {
    throw new TypeError('Illegal invocation');
  }
};
await using docker = await Docker.connect({ clock: globalThis, host: ${JSON.stringify(engine.host)} });
const container = await docker.containers.find('c1');
process.stdout.write(await container.readFile('/run.sh'));`,
      { HOME: scratch.path },
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, '#!/bin/sh\n');
  });

  test('stat() of a 500 rejects with a DockerEngineError of that status', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url === '/v1.51/containers/c1/json') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: 'c1' }));
          return;
        }
        response.writeHead(500);
        response.end();
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const statting = container.stat('/srv/run.sh');

    // Assert
    await assert.rejects(statting, (error: unknown) => {
      assert.ok(error instanceof DockerEngineError, String(error));
      assert.ok(!(error instanceof ContainerNotFoundError));
      assert.equal(error.status, 500);
      assert.deepEqual(error.request, {
        method: 'HEAD',
        path: '/containers/c1/archive',
      });
      return true;
    });
  });

  test('readFile() of an archive with a bad header checksum, of one that ends inside an entry, and of one with no entry rejects with a DockerError that is not an engine error', async () => {
    // Arrange: the engine answers each archive request with 200 and a broken tar.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const valid = await packTar([
      {
        header: {
          name: 'run.sh',
          type: 'file',
          size: 1000,
          mtime: new Date(0),
        },
        body: new Uint8Array(1000),
      },
    ]);
    const badChecksum = valid.slice();
    badChecksum[0] = 'x'.charCodeAt(0);
    const archives = new Map<string, Uint8Array>([
      ['/checksum', badChecksum],
      ['/cut', valid.subarray(0, 512 + 100)],
      ['/empty', new Uint8Array(1024)],
    ]);
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const url = new URL(request.url ?? '', 'http://engine');
        if (url.pathname === '/v1.51/containers/c1/json') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: 'c1' }));
          return;
        }
        const archive = archives.get(url.searchParams.get('path') ?? '');
        if (
          url.pathname === '/v1.51/containers/c1/archive' &&
          archive !== undefined
        ) {
          response.writeHead(200, { 'Content-Type': 'application/x-tar' });
          response.end(archive);
          return;
        }
        response.writeHead(500);
        response.end();
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const readings = await Promise.allSettled(
      [...archives.keys()].map((path) => container.readFile(path)),
    );

    // Assert
    const refused = readings.filter(
      (reading) =>
        reading.status === 'rejected' &&
        reading.reason instanceof DockerError &&
        !(reading.reason instanceof DockerEngineError),
    );
    assert.notEqual(readings.length, 0);
    assert.deepEqual(readings, refused);
  });
});
