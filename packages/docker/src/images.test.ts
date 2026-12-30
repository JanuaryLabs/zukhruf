import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  Docker,
  DockerEngineError,
  ImageNotFoundError,
  UnsupportedEngineError,
} from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';

const AMD64 = { os: 'linux', architecture: 'amd64' };
const ARM64 = { os: 'linux', architecture: 'arm64' };

/**
 * The connections of a client in this process to its fake engine: those that
 * open in `run`, whose requests come one after the other. Disposal stops the
 * watch for new ones.
 */
function clientConnections() {
  const client = new AsyncLocalStorage<true>();
  const sockets: Socket[] = [];
  const onSocket = (message: unknown) => {
    const socket: unknown = Reflect.get(Object(message), 'socket');
    if (client.getStore() === true && socket instanceof Socket)
      sockets.push(socket);
  };
  subscribe('net.client.socket', onSocket);
  return {
    run: <T>(call: () => T): T => client.run(true, call),
    /**
     * Resolves when the client read each byte that the engine wrote for
     * `response`, so the next bytes come to the client in a read of their own.
     */
    async read(response: ServerResponse): Promise<void> {
      const socket = sockets.at(-1);
      assert.ok(socket);
      assert.ok(response.socket);
      while (socket.bytesRead < response.socket.bytesWritten)
        await once(socket, 'data');
    },
    [Symbol.dispose]: () => {
      unsubscribe('net.client.socket', onSocket);
    },
  };
}

describe('docker.images', () => {
  test('a pull that the engine answers with 404 is an ImageNotFoundError with the reference', async () => {
    // Arrange: the answer of an engine for a repository that the registry does not have.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (_request, response) => {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            message:
              "pull access denied for zukhruf-missing/none, repository does not exist or may require 'docker login'",
          }),
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const reference = 'zukhruf-missing/none:1';

    // Act
    const pulling = docker.images.pull(reference);

    // Assert
    await assert.rejects(pulling, (error: unknown) => {
      assert.ok(error instanceof ImageNotFoundError);
      assert.equal(error.image, reference);
      assert.equal(error.status, 404);
      assert.deepEqual(error.request, {
        method: 'POST',
        path: '/images/create',
      });
      return true;
    });
  });

  test('an error in the progress of a pull is a DockerEngineError with no status, also when the lines arrive in parts', async () => {
    // Arrange: the engine answers 200, then reports the error in the progress. It sends each part once the client read the one before.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    using client = clientConnections();
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{"status":"Pulling from library/app","id":"1"}\n{"sta');
        // The line of the error ends in the middle of the two bytes of 'é'.
        const rest = Buffer.from(
          'tus":"Downloading"}\n{"errorDetail":{"message":"unexpected EOF é"},"error":"unexpected EOF é"}\n{"status":"Done"}\n',
        );
        const middle = rest.indexOf(Buffer.from('é')) + 1;
        void (async () => {
          await client.read(response);
          response.write(rest.subarray(0, middle));
          await client.read(response);
          response.end(rest.subarray(middle));
        })();
      },
    });
    await using docker = await client.run(() =>
      Docker.connect({ clock: globalThis, host: engine.host }),
    );

    // Act
    const pulling = client.run(() => docker.images.pull('app:1'));

    // Assert
    await assert.rejects(pulling, (error: unknown) => {
      assert.ok(error instanceof DockerEngineError);
      assert.ok(!(error instanceof ImageNotFoundError));
      assert.equal(error.status, undefined);
      assert.equal(error.message, 'unexpected EOF é');
      assert.deepEqual(error.request, {
        method: 'POST',
        path: '/images/create',
      });
      return true;
    });
    const query = new URL(engine.paths.at(-1) ?? '', 'http://engine')
      .searchParams;
    assert.equal(query.get('fromImage'), 'app:1');
    assert.equal(query.get('tag'), null);
  });

  test('a pull reads the progress to its end, names the tag latest for a bare repository, and sends auth as base64url JSON', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    using client = clientConnections();
    const auths: (string | undefined)[] = [];
    const pullAnswer = Promise.withResolvers<ServerResponse>();
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url?.endsWith('/info')) {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end('{}');
          return;
        }
        const header = request.headers['x-registry-auth'];
        auths.push(typeof header === 'string' ? header : undefined);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{"status":"Pulling"}\n');
        pullAnswer.resolve(response);
      },
    });
    await using docker = await client.run(() =>
      Docker.connect({ clock: globalThis, host: engine.host }),
    );
    const auth = {
      username: 'me',
      password: 'tok+/en?',
      serveraddress: 'ghcr.io',
    };
    let ended = false;

    // Act: the client reads the first message, and then sends a request and reads its answer. A pull that does not wait for the end resolves meanwhile.
    const pulling = client
      .run(() => docker.images.pull('ghcr.io/example/app', { auth }))
      .then(() => ended);
    const response = await pullAnswer.promise;
    await client.read(response);
    await docker.info();
    ended = true;
    response.end('{"status":"Status: Downloaded newer image"}\n');
    const resolvedAfterEnd = await pulling;

    // Assert
    assert.equal(resolvedAfterEnd, true);
    const pullPath =
      engine.paths.find((path) => path.includes('/images/create')) ?? '';
    const query = new URL(pullPath, 'http://engine').searchParams;
    assert.equal(query.get('fromImage'), 'ghcr.io/example/app');
    assert.equal(query.get('tag'), 'latest');
    const header = auths.at(-1) ?? '';
    assert.match(header, /^[\w-]+={0,2}$/);
    assert.deepEqual(
      JSON.parse(Buffer.from(header, 'base64url').toString()),
      auth,
    );
  });

  void test.each(['pull', 'push'] as const, (operation) =>
    test(`${operation}() sends auth as padded base64url, which the URLEncoding of Go decodes: its length is a multiple of 4`, async () => {
      // Arrange: a JSON of 37 bytes, so base64 of it ends with padding.
      await using scratch = await new TemporaryFiles().directory(
        'docker-test-',
      );
      const auths: string[] = [];
      await using engine = await fakeEngine({
        directory: scratch.path,
        apiVersion: '1.51',
        answer: (request, response) => {
          const header = request.headers['x-registry-auth'];
          if (typeof header === 'string') auths.push(header);
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end('{"status":"Done"}\n');
        },
      });
      await using docker = await Docker.connect({
        clock: globalThis,
        host: engine.host,
      });
      const auth = { username: 'me', password: 'pwd' };
      assert.notEqual(JSON.stringify(auth).length % 3, 0);

      // Act
      await docker.images[operation]('ghcr.io/example/app:1', { auth });

      // Assert
      assert.equal(auths.length, 1);
      const [header = ''] = auths;
      assert.match(header, /^[\w-]+={1,2}$/);
      assert.equal(header.length % 4, 0);
      const standard = header.replaceAll('-', '+').replaceAll('_', '/');
      assert.deepEqual(
        JSON.parse(Buffer.from(standard, 'base64').toString('utf8')),
        auth,
      );
    }),
  );

  test('an error in the progress of a push of an image that is on the engine is a DockerEngineError with no status, not ImageNotFoundError', async () => {
    // Arrange: the engine answers 200, reports the error of the registry in the progress, and has the image.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const { pathname } = new URL(request.url ?? '', 'http://engine');
        if (
          request.method === 'POST' &&
          pathname === '/v1.51/images/registry.test%2Fapp/push'
        ) {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            '{"status":"The push refers to repository [registry.test/app]"}\n{"errorDetail":{"message":"connection refused"},"error":"connection refused"}\n',
          );
        } else if (
          request.method === 'GET' &&
          pathname === '/v1.51/images/registry.test%2Fapp%3A1/json'
        ) {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: 'sha256:1' }));
        } else {
          response.writeHead(500, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ message: 'unexpected request' }));
        }
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });

    // Act
    const pushing = docker.images.push('registry.test/app:1', {
      auth: { username: 'nobody', password: 'none' },
    });

    // Assert
    await assert.rejects(pushing, (error: unknown) => {
      assert.ok(error instanceof DockerEngineError);
      assert.ok(!(error instanceof ImageNotFoundError));
      assert.equal(error.status, undefined);
      assert.equal(error.message, 'connection refused');
      assert.deepEqual(error.request, {
        method: 'POST',
        path: '/images/registry.test%2Fapp/push',
      });
      return true;
    });
  });

  test('an error in the progress of a push of an image that is not on the engine is an ImageNotFoundError with the reference', async () => {
    // Arrange: the engine answers 200, reports the error in the progress, and an inspect of the reference gets 404.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const { pathname } = new URL(request.url ?? '', 'http://engine');
        if (
          request.method === 'POST' &&
          pathname === '/v1.51/images/registry.test%2Fapp/push'
        ) {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            '{"errorDetail":{"message":"An image does not exist locally with the tag: registry.test/app"},"error":"An image does not exist locally with the tag: registry.test/app"}\n',
          );
        } else if (
          request.method === 'GET' &&
          pathname === '/v1.51/images/registry.test%2Fapp%3A1/json'
        ) {
          response.writeHead(404, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({ message: 'No such image: registry.test/app:1' }),
          );
        } else {
          response.writeHead(500, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ message: 'unexpected request' }));
        }
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });

    // Act
    const pushing = docker.images.push('registry.test/app:1', {
      auth: { username: 'nobody', password: 'none' },
    });

    // Assert
    await assert.rejects(pushing, (error: unknown) => {
      assert.ok(error instanceof ImageNotFoundError);
      assert.equal(error.image, 'registry.test/app:1');
      assert.equal(error.status, undefined);
      return true;
    });
  });

  void test.each(
    [
      {
        name: 'inspect() with one platform at API 1.48',
        apiVersion: '1.48',
        minimumVersion: '1.49',
        call: (docker: Docker) =>
          docker.images.inspect('alpine:3', { platform: AMD64 }),
      },
      {
        name: 'save() with one platform at API 1.47',
        apiVersion: '1.47',
        minimumVersion: '1.48',
        call: (docker: Docker) =>
          docker.images.save(['alpine:3'], { platform: AMD64 }),
      },
      {
        name: 'load() with one platform at API 1.47',
        apiVersion: '1.47',
        minimumVersion: '1.48',
        call: (docker: Docker) =>
          docker.images.load(new Uint8Array(1024), { platform: AMD64 }),
      },
      {
        name: 'save() with two platforms at API 1.51',
        apiVersion: '1.51',
        minimumVersion: '1.52',
        call: (docker: Docker) =>
          docker.images.save(['alpine:3'], { platform: [AMD64, ARM64] }),
      },
      {
        name: 'load() with two platforms at API 1.51',
        apiVersion: '1.51',
        minimumVersion: '1.52',
        call: (docker: Docker) =>
          docker.images.load(new Uint8Array(1024), {
            platform: [AMD64, ARM64],
          }),
      },
    ],
    ({ name, apiVersion, minimumVersion, call }) =>
      test(`${name} rejects with UnsupportedEngineError before the request, because the call needs API ${minimumVersion}`, async () => {
        // Arrange
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        await using engine = await fakeEngine({
          directory: scratch.path,
          apiVersion,
        });
        await using docker = await Docker.connect({
          clock: globalThis,
          host: engine.host,
        });

        // Act
        const calling = call(docker);

        // Assert
        await assert.rejects(calling, (error: unknown) => {
          assert.ok(error instanceof UnsupportedEngineError);
          assert.equal(error.host, engine.host);
          assert.equal(error.engineVersion, apiVersion);
          assert.equal(error.minimumVersion, minimumVersion);
          return true;
        });
        assert.deepEqual(engine.paths, ['/_ping']);
      }),
  );

  void test.each(
    [
      {
        name: 'inspect() with one platform',
        apiVersion: '1.49',
        platforms: [{ ...ARM64, variant: 'v8' }],
        call: (docker: Docker) =>
          docker.images.inspect('alpine:3', {
            platform: { ...ARM64, variant: 'v8' },
          }),
      },
      {
        name: 'save() with one platform',
        apiVersion: '1.48',
        platforms: [AMD64],
        call: async (docker: Docker) =>
          (
            await docker.images.save(['alpine:3'], { platform: AMD64 })
          ).cancel(),
      },
      {
        name: 'save() with two platforms',
        apiVersion: '1.52',
        platforms: [AMD64, ARM64],
        call: async (docker: Docker) =>
          (
            await docker.images.save(['alpine:3'], {
              platform: [AMD64, ARM64],
            })
          ).cancel(),
      },
      {
        name: 'load() with one platform',
        apiVersion: '1.48',
        platforms: [AMD64],
        call: (docker: Docker) =>
          docker.images.load(new Uint8Array(0), { platform: AMD64 }),
      },
      {
        name: 'load() with two platforms',
        apiVersion: '1.52',
        platforms: [AMD64, ARM64],
        call: (docker: Docker) =>
          docker.images.load(new Uint8Array(0), { platform: [AMD64, ARM64] }),
      },
    ],
    ({ name, apiVersion, platforms, call }) =>
      test(`at its lowest API version ${apiVersion}, ${name} sends each platform as one platform parameter of OCI platform JSON`, async () => {
        // Arrange: an engine at the version of the call that answers with an empty success.
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        const platformsOf = (path: string | undefined): unknown[] =>
          new URL(path ?? '', 'http://engine').searchParams
            .getAll('platform')
            .map((each): unknown => JSON.parse(each));
        await using engine = await fakeEngine({
          directory: scratch.path,
          apiVersion,
          answer: (request, response) => {
            request.resume();
            if (request.url?.includes('/json')) {
              response.writeHead(200, { 'Content-Type': 'application/json' });
              response.end(JSON.stringify({ Id: 'sha256:0' }));
              return;
            }
            response.writeHead(200);
            response.end();
          },
        });
        await using docker = await Docker.connect({
          clock: globalThis,
          host: engine.host,
        });

        // Act
        await call(docker);

        // Assert
        const [, request] = engine.paths;
        assert.match(request ?? '', new RegExp(`^/v${apiVersion}/images/`));
        assert.deepEqual(platformsOf(request), platforms);
      }),
  );
});
