import assert from 'node:assert/strict';
import { hash, randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { packTar, unpackTar } from 'modern-tar';

import { Lock } from '@zukhruf/async';
import {
  type Docker,
  DockerEngineError,
  ImageInUseError,
  ImageNotFoundError,
  UnsupportedEngineError,
} from '@zukhruf/docker';

import { connect, containerBody } from './testing/engine.ts';

const HELLO = 'hello-world';
const AMD64 = { os: 'linux', architecture: 'amd64' };
const ARM64 = { os: 'linux', architecture: 'arm64' };

/** Removes the names that a test gave to images. */
async function removeNames(docker: Docker, ...names: string[]): Promise<void> {
  for (const name of names) await docker.images.remove(name);
}

/** Pulls HELLO when the engine does not have it. */
async function pullHello(docker: Docker): Promise<void> {
  if (!(await docker.images.inspect(HELLO))) await docker.images.pull(HELLO);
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

describe('docker.images', () => {
  test('inspect() gives the image by a short or a full reference, or undefined for an image that is not on the engine', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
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

  test('tag() gives the image a second name that inspect() and list() find, tag() of a missing image is an ImageNotFoundError, and remove() of the name resolves twice', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await pullHello(docker);
    const run = randomUUID();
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
      await removeNames(docker, name);
    }
  });

  test('save() and load() carry images: two removed names come back with the same ID', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await pullHello(docker);
    const run = randomUUID();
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
      await removeNames(docker, first, second);
    }
  });

  test('load() of bytes that are not an image archive rejects with a DockerEngineError with no status', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);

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

  test('push() of an image that is not on the engine rejects with ImageNotFoundError: the engine reports it in the progress after 200', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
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

  test('remove() of an image that a container uses rejects with ImageInUseError', async (t) => {
    // Arrange: an image whose content holds the ID of this run, so no other
    // test or run can give its ID a second name. On the classic image store, a
    // removal by ID of an image with a second name meets that name before the
    // container: "image is referenced in multiple repositories" (#3732).
    await using docker = await connect(t.signal);
    const run = randomUUID();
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
      await using _user = await docker.containers.create(
        await containerBody(t.signal, { Image: name, Cmd: ['/run'] }),
      );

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
      await removeNames(docker, name);
    }
  });

  test('save() with a platform gives only the content of that platform of a multi-platform image', async (t) => {
    // Arrange: a tag for each platform. The containerd image store keeps both
    // platforms under each tag; the classic image store keeps one platform per tag.
    await using docker = await connect(t.signal);
    const run = randomUUID();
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
      await removeNames(docker, ...tags);
    }
  });

  test('inspect() with a platform gives that platform of a multi-platform image, or UnsupportedEngineError below API 1.49', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const run = randomUUID();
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
      assert.deepEqual(
        inspected.map((result): unknown => {
          if (result.status === 'fulfilled') return result.value?.Architecture;
          const reason: unknown = result.reason;
          return reason instanceof UnsupportedEngineError
            ? reason.minimumVersion
            : reason;
        }),
        major === 1 && minor < 49 ? ['1.49', '1.49'] : ['amd64', 'arm64'],
      );
    } finally {
      await removeNames(docker, ...tags);
    }
  });

  test('load() with a platform that the archive does not have loads no image', async (t) => {
    // Arrange: an archive of the amd64 platform only, under a name of this run.
    await using docker = await connect(t.signal);
    const run = randomUUID();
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
      assert.ok(
        loading === undefined ||
          (loading instanceof DockerEngineError &&
            loading.status === undefined &&
            /platform/.test(loading.message)),
        String(loading),
      );
      const loaded =
        loading === undefined ? await docker.images.inspect(name) : undefined;
      assert.equal(loaded, undefined);
    } finally {
      await removeNames(docker, name);
    }
  });
});
