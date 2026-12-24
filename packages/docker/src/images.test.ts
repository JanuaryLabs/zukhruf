import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { hash, randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe } from 'node:test';

import { packTar, unpackTar } from 'modern-tar';

import { Lock } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  Docker,
  DockerEngineError,
  ImageInUseError,
  ImageNotFoundError,
  UnsupportedEngineError,
} from './index.ts';
import {
  TEST_LABEL,
  connect,
  heldRun,
  removeLabeled,
} from './testing/engine.ts';
import { fakeEngine } from './testing/fake-engine.ts';

const HELLO = 'hello-world';

/** Removes each container with the label of this test run, then the names of this run. */
async function removeOwn(
  docker: Docker,
  run: string,
  ...names: string[]
): Promise<void> {
  await removeLabeled(docker, run);
  for (const name of names) await docker.images.remove(name);
}

/** A multi-platform image that no other test uses, so a pull of one platform changes no other test. */
const MULTI_PLATFORM = 'hello-world:linux';
/**
 * A pull names the image by its registry reference, so a test that pulls a
 * platform of MULTI_PLATFORM cannot pull it under a name of its own run. At
 * disposal this removes the name, and each digest reference that a pull of
 * the test added, when the name was not on the engine before the test: on the
 * classic image store the amd64 platform has the ID of hello-world:latest, and
 * a name left behind is a second name of that ID for every later run (#4358).
 * The classic image store keeps the digest reference of a pull, also after a
 * pull of another platform moves the tag, and after a removal of the tag while
 * another tag of the repository names that image. Two runs at once on one
 * engine share the name: the first to finish removes it under the other.
 * In one run, the tests of this file run at the same time (nx ADR 0026), and
 * a pull of one platform moves the name under a test that reads another, or
 * the disposal of one test removes it under the next (#7090). So the tests
 * that use the name take turns on it, from the first pull to the disposal.
 */
const multiPlatformTurn = new Lock();
async function multiPlatformPulls(
  docker: Docker,
  signal: AbortSignal,
): Promise<
  AsyncDisposable & {
    pull(platform: string): Promise<void>;
  }
> {
  using turn = new DisposableStack();
  turn.use(await multiPlatformTurn.acquire({ signal }));
  const existed = (await docker.images.inspect(MULTI_PLATFORM)) !== undefined;
  const added = new Set<string>();
  const held = turn.move();
  return {
    async pull(platform) {
      const before = new Set(
        (await docker.images.list()).flatMap((image) => image.RepoDigests),
      );
      await docker.images.pull(MULTI_PLATFORM, { platform });
      const pulled = await docker.images.inspect(MULTI_PLATFORM);
      for (const digest of new Set(pulled?.RepoDigests).difference(before)) {
        added.add(digest);
      }
    },
    async [Symbol.asyncDispose]() {
      try {
        if (existed) return;
        for (const digest of added) await docker.images.remove(digest);
        await docker.images.remove(MULTI_PLATFORM);
      } finally {
        held.dispose();
      }
    },
  };
}
const AMD64 = { os: 'linux', architecture: 'amd64' };
const ARM64 = { os: 'linux', architecture: 'arm64' };

/**
 * The architecture of each image configuration in a saved archive: each blob
 * that is JSON with an architecture and a rootfs. A layer is not JSON. The
 * attestation manifest of a platform has a configuration with the
 * architecture 'unknown', so it does not count.
 */
async function archiveArchitectures(
  archive: ReadableStream<Uint8Array>,
): Promise<string[]> {
  const architectures: string[] = [];
  for (const entry of await unpackTar(archive, { strict: true })) {
    if (entry.header.type !== 'file' || !entry.header.name.startsWith('blobs/'))
      continue;
    let blob: unknown;
    try {
      blob = JSON.parse(new TextDecoder().decode(entry.data));
    } catch {
      continue;
    }
    const architecture: unknown = Reflect.get(Object(blob), 'architecture');
    if (
      typeof architecture === 'string' &&
      architecture !== 'unknown' &&
      Reflect.get(Object(blob), 'rootfs') !== undefined
    )
      architectures.push(architecture);
  }
  return architectures;
}

async function bytesOf(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  return Buffer.concat(await Array.fromAsync(stream));
}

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
  test('inspect() gives the image by a short or a full reference, or undefined for an image that is not on the engine', async () => {
    // Arrange
    await using docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    if (!(await docker.images.inspect('alpine:3'))) {
      await docker.images.pull('alpine:3');
    }

    // Act
    const present = await docker.images.inspect('alpine:3');
    const full = await docker.images.inspect('docker.io/library/alpine:3');
    const missing = await docker.images.inspect(
      `zukhruf-missing-${randomUUID()}:1`,
    );

    // Assert
    assert.match(present?.Id ?? '', /^sha256:/);
    assert.equal(full?.Id, present?.Id);
    assert.equal(missing, undefined);
  });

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

  test('tag() gives the image a second name that inspect() and list() find, tag() of a missing image is an ImageNotFoundError, and remove() of the name resolves twice', async (t) => {
    // Arrange
    await using docker = await connect(HELLO, t.signal);
    const run = await heldRun(t.signal);
    const name = `zukhruf-test-${run}:x`;
    const missing = `zukhruf-missing-${run}:1`;
    try {
      const hello = await docker.images.inspect(HELLO);
      // A second image on the engine, so a list that ignores the filter gives more than one ID.
      if (!(await docker.images.inspect('alpine:3'))) {
        await docker.images.pull('alpine:3');
      }

      // Act
      await docker.images.tag(HELLO, name);
      const tagged = await docker.images.inspect(name);
      const listed = await docker.images.list({
        filters: { reference: [name] },
      });
      const tagMissing = docker.images.tag(missing, `zukhruf-test-${run}:y`);
      await Promise.allSettled([tagMissing]);
      await docker.images.remove(name);
      const removed = await docker.images.inspect(name);
      await docker.images.remove(name);

      // Assert
      assert.equal(tagged?.Id, hello?.Id);
      assert.deepEqual(
        listed.map(({ Id }) => Id),
        [hello?.Id],
      );
      await assert.rejects(tagMissing, (error) => {
        assert.ok(error instanceof ImageNotFoundError);
        assert.equal(error.image, missing);
        assert.equal(error.status, 404);
        return true;
      });
      assert.equal(removed, undefined);
      assert.equal(
        await docker.images.inspect(HELLO).then((image) => image?.Id),
        hello?.Id,
      );
    } finally {
      await removeOwn(docker, run, name);
    }
  });

  test('save() and load() carry images: two removed names come back with the same ID', async (t) => {
    // Arrange
    await using docker = await connect(HELLO, t.signal);
    const run = await heldRun(t.signal);
    const first = `zukhruf-test-${run}:x`;
    const second = `zukhruf-test-${run}:y`;
    try {
      await docker.images.tag(HELLO, first);
      await docker.images.tag(HELLO, second);
      const saved = await docker.images.inspect(first);

      // Act
      const archive = await bytesOf(await docker.images.save([first, second]));
      await docker.images.remove(first);
      await docker.images.remove(second);
      const removed = await Promise.all([
        docker.images.inspect(first),
        docker.images.inspect(second),
      ]);
      await docker.images.load(ReadableStream.from([archive]));
      const loaded = await Promise.all([
        docker.images.inspect(first),
        docker.images.inspect(second),
      ]);

      // Assert
      assert.deepEqual(removed, [undefined, undefined]);
      assert.deepEqual(
        loaded.map((image) => image?.Id),
        [saved?.Id, saved?.Id],
      );
    } finally {
      await removeOwn(docker, run, first, second);
    }
  });

  test('load() of bytes that are not an image archive rejects with a DockerEngineError with no status', async () => {
    // Arrange
    await using docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });

    // Act
    const loading = docker.images.load(new Uint8Array(1024));

    // Assert
    await assert.rejects(loading, (error) => {
      assert.ok(error instanceof DockerEngineError);
      assert.equal(error.status, undefined);
      assert.deepEqual(error.request, {
        method: 'POST',
        path: '/images/load',
      });
      return true;
    });
  });

  test('push() of an image that is not on the engine rejects with ImageNotFoundError: the engine reports it in the progress after 200', async () => {
    // Arrange
    await using docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    const missing = `zukhruf-missing-${randomUUID()}:1`;

    // Act
    const pushing = docker.images.push(missing, {
      auth: { username: 'nobody', password: 'none' },
    });

    // Assert
    await assert.rejects(pushing, (error) => {
      assert.ok(error instanceof ImageNotFoundError);
      assert.equal(error.image, missing);
      assert.equal(error.status, undefined);
      return true;
    });
  });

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

  test('remove() of an image that a container uses rejects with ImageInUseError', async (t) => {
    // Arrange: an image whose content holds the ID of this run, so no other
    // test or run can give its ID a second name. On the classic image store, a
    // removal by ID of an image with a second name meets that name before the
    // container: "image is referenced in multiple repositories" (#3732).
    await using docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    const run = await heldRun(t.signal);
    const name = `zukhruf-test-${run}:x`;
    const file = (name: string, data: Uint8Array) => ({
      header: {
        name,
        type: 'file' as const,
        size: data.byteLength,
        mode: 0o644,
        uid: 0,
        gid: 0,
        mtime: new Date(0),
      },
      body: data,
    });
    const layer = await packTar([file('run', new TextEncoder().encode(run))]);
    const diffId = hash('sha256', layer, 'hex');
    // No architecture, so the engine of any platform creates the container; a
    // create needs a command, which the container never runs.
    const config = JSON.stringify({
      os: 'linux',
      config: { Cmd: ['/run'] },
      rootfs: { type: 'layers', diff_ids: [`sha256:${diffId}`] },
    });
    const manifest = JSON.stringify([
      { Config: 'config.json', RepoTags: [name], Layers: ['layer.tar'] },
    ]);
    try {
      await docker.images.load(
        await packTar([
          file('manifest.json', new TextEncoder().encode(manifest)),
          file('config.json', new TextEncoder().encode(config)),
          file('layer.tar', layer),
        ]),
      );
      const image = await docker.images.inspect(name);
      assert.ok(image);
      await docker.containers.create({
        Image: name,
        Labels: { [TEST_LABEL]: run },
      });

      // Act
      const removing = docker.images.remove(image.Id);

      // Assert
      await assert.rejects(removing, (error) => {
        assert.ok(error instanceof ImageInUseError);
        assert.equal(error.image, image.Id);
        assert.equal(error.status, 409);
        assert.match(error.message, /container/);
        return true;
      });
      assert.equal((await docker.images.inspect(name))?.Id, image.Id);
    } finally {
      await removeOwn(docker, run, name);
    }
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

  test('save() with a platform gives only the content of that platform of a multi-platform image', async (t) => {
    // Arrange: a tag for each platform. The containerd image store keeps both
    // platforms under each tag; the classic image store keeps one platform per tag.
    await using docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    const run = await heldRun(t.signal);
    const tags = [`zukhruf-test-${run}:amd64`, `zukhruf-test-${run}:arm64`];
    await using multiPlatform = await multiPlatformPulls(docker, t.signal);
    try {
      for (const [index, platform] of [AMD64, ARM64].entries()) {
        await multiPlatform.pull(`linux/${platform.architecture}`);
        await docker.images.tag(MULTI_PLATFORM, tags[index] ?? '');
      }

      // Act
      const saved = await Promise.all(
        [AMD64, ARM64].map((platform, index) =>
          docker.images
            .save([tags[index] ?? ''], { platform })
            .then(archiveArchitectures),
        ),
      );

      // Assert
      assert.deepEqual(saved, [['amd64'], ['arm64']]);
    } finally {
      await removeOwn(docker, run, ...tags);
    }
  });

  test('inspect() with a platform gives that platform of a multi-platform image, or UnsupportedEngineError below API 1.49', async (t) => {
    // Arrange
    await using docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    const run = await heldRun(t.signal);
    const tags = [`zukhruf-test-${run}:amd64`, `zukhruf-test-${run}:arm64`];
    await using multiPlatform = await multiPlatformPulls(docker, t.signal);
    try {
      for (const [index, platform] of [AMD64, ARM64].entries()) {
        await multiPlatform.pull(`linux/${platform.architecture}`);
        await docker.images.tag(MULTI_PLATFORM, tags[index] ?? '');
      }

      // Act
      const inspected = await Promise.allSettled(
        [AMD64, ARM64].map((platform, index) =>
          docker.images.inspect(tags[index] ?? '', { platform }),
        ),
      );

      // Assert: the engine of the run decides the partition. Docker 28.0 (API 1.48) has no platform for an inspect.
      const [major = 0, minor = 0] = docker.apiVersion.split('.').map(Number);
      if (major === 1 && minor < 49) {
        for (const result of inspected) {
          assert.equal(result.status, 'rejected');
          assert.ok(result.reason instanceof UnsupportedEngineError);
          assert.equal(result.reason.minimumVersion, '1.49');
        }
      } else {
        assert.deepEqual(
          inspected.map((result): unknown =>
            result.status === 'fulfilled'
              ? result.value?.Architecture
              : result.reason,
          ),
          ['amd64', 'arm64'],
        );
      }
    } finally {
      await removeOwn(docker, run, ...tags);
    }
  });

  test('load() with a platform that the archive does not have loads no image', async (t) => {
    // Arrange: an archive of the amd64 platform only, under a name of this run.
    await using docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    const run = await heldRun(t.signal);
    const name = `zukhruf-test-${run}:amd64`;
    await using multiPlatform = await multiPlatformPulls(docker, t.signal);
    try {
      await multiPlatform.pull('linux/amd64');
      await docker.images.tag(MULTI_PLATFORM, name);
      const archive = await bytesOf(
        await docker.images.save([name], { platform: AMD64 }),
      );
      await docker.images.remove(name);

      // Act
      const loading = await docker.images
        .load(archive, { platform: ARM64 })
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      // Assert: the containerd image store reports the platform in the
      // progress; the classic image store skips the image and resolves.
      if (loading === undefined) {
        assert.equal(await docker.images.inspect(name), undefined);
      } else {
        assert.ok(loading instanceof DockerEngineError);
        assert.equal(loading.status, undefined);
        assert.match(loading.message, /platform/);
      }
    } finally {
      await removeOwn(docker, run, name);
    }
  });
});
