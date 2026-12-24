import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { Docker, ImageNotFoundError } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner, LeaseLostError } from './index.ts';
import { engine, skip } from './testing/engine.ts';
import { IMAGES, SLEEP } from './testing/images.ts';
import { OWNER_LABEL } from './testing/labels.ts';
import { removeOutside } from './testing/objects.ts';
import { owner } from './testing/owner-process.ts';
import { relayTo } from './testing/relay.ts';
import { aborted, left, nextLine } from './testing/waits.ts';

describe('the end of a process', () => {
  test('by SIGKILL leaves neither its running container nor a lease', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using child = await owner(
      `const { container } = await owner.container(${JSON.stringify(SLEEP)});
       await container.start(); console.log('started');
       await new Promise((resolve) => process.stdin.resume().on('end', resolve));`,
      scene,
      t.signal,
    );
    await child.lines()[Symbol.asyncIterator]().next();
    // The container with its lease, and the lease of the owner with its reaper.
    assert.equal((await scene.containers()).length, 4);

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    await left(scene, 0, t.signal);
  });

  test('comes by itself when its only work was a container, and leaves nothing', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);

    // Act
    await using child = await owner(
      `const { container } = await owner.container(${JSON.stringify(SLEEP)});
       await container.start(); console.log(container.id);`,
      scene,
      t.signal,
    );
    const id = await nextLine(child.lines()[Symbol.asyncIterator]());
    const end = await child.ended;

    // Assert
    assert.equal(end.exitCode, 0);
    assert.equal(typeof id, 'string');
    await left(scene, 0, t.signal);
  });
});

describe('an owner', () => {
  test('makes no request before its first call', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);

    // Act
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });

    // Assert
    assert.deepEqual(await scene.containers(), []);
    assert.equal(mine.signal.aborted, false);
  });

  test('gives its client, so a package that takes only the owner creates on its engine', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const name = `owner-client-${scene.run}`;

    // Act
    await mine.docker.volumes.create({
      Name: name,
      Labels: await mine.labels(),
    });

    // Assert
    assert.deepEqual(await scene.objects(), [name]);
  });

  test('has one lease for calls that come together, also when the first one aborts', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const controller = new AbortController();
    const reason = new Error('the caller stopped waiting');
    const first = mine.container(SLEEP, { signal: controller.signal });
    const others = Promise.all([mine.container(SLEEP), mine.container(SLEEP)]);

    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(first, reason);
    const [second, third] = await others;
    const [one, two] = [
      await second.container.inspect(),
      await third.container.inspect(),
    ];
    assert.equal(
      one.Config?.Labels?.[OWNER_LABEL],
      two.Config?.Labels?.[OWNER_LABEL],
    );
    // Two containers with a lease each, and the lease of the owner with its reaper.
    await left(scene, 6, t.signal);
  });

  void test.each([['lease'], ['reaper']] as const, ([part]) =>
    test(`whose ${part} did not start leaves nothing, and starts at the next call`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      const image = `zukhruf-reaper-test:${scene.run}`;
      await using mine = new DockerOwner({
        ...scene,
        images: { ...IMAGES, [part]: image },
        clock: globalThis,
      });
      await assert.rejects(mine.container(SLEEP), ImageNotFoundError);
      await left(scene, 0, t.signal);
      await using cleanup = new AsyncDisposableStack();
      await scene.docker.images.tag(IMAGES[part], image);
      cleanup.defer(() => scene.docker.images.remove(image, { force: true }));

      // Act
      await using leased = await mine.container(SLEEP);

      // Assert
      const { State } = await leased.container.inspect();
      assert.equal(State?.Status, 'created');
      assert.equal(mine.signal.aborted, false);
    }),
  );

  test('that is disposed ends its running container, and a later call rejects', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const leased = await mine.container(SLEEP);
    await leased.container.start();

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(mine.container(SLEEP), /The owner is disposed/);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    assert.equal(mine.signal.aborted, false);
    await left(scene, 0, t.signal);
    await mine[Symbol.asyncDispose]();
  });

  test(
    'that is disposed while its lease starts rejects the call, and leaves nothing',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using relay = await relayTo(scene.docker.host);
      relay.keepBack(scene.run);
      await using docker = await relay.connect();
      const mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
        clock: globalThis,
      });
      const creating = mine.container(SLEEP);
      const rejected = assert.rejects(creating, /The owner is disposed/);
      await relay.seen;
      assert.equal((await scene.containers()).length, 1);

      // Act
      await mine[Symbol.asyncDispose]();

      // Assert
      await rejected;
      relay.pass();
      await left(scene, 0, t.signal);
    },
  );

  test('whose client is disposed loses its lease and its containers', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    const mine = new DockerOwner({
      docker,
      images: IMAGES,
      labels: scene.labels,
      clock: globalThis,
    });
    const leased = await mine.container(SLEEP);
    await leased.container.start();

    // Act
    await docker[Symbol.asyncDispose]();

    // Assert
    await aborted(mine.signal, t.signal);
    await aborted(leased.signal, t.signal);
    assert.ok(mine.signal.reason instanceof LeaseLostError);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    await left(scene, 0, t.signal);
  });

  test(
    'whose connections are cut loses its lease and its containers',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using relay = await relayTo(scene.docker.host);
      await using docker = await relay.connect();
      const mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
        clock: globalThis,
      });
      const leased = await mine.container(SLEEP);
      await leased.container.start();

      // Act
      relay.cut();

      // Assert
      await aborted(mine.signal, t.signal);
      await aborted(leased.signal, t.signal);
      assert.ok(mine.signal.reason instanceof LeaseLostError);
      assert.ok(leased.signal.reason instanceof LeaseLostError);
      await left(scene, 0, t.signal);
    },
  );

  test('whose lease somebody removes ends its containers, and each call rejects with LeaseLostError', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const leased = await mine.container(SLEEP);
    await leased.container.start();
    const { Config } = await leased.container.inspect();

    // Act
    await removeOutside(scene.docker, Config?.Labels?.[OWNER_LABEL]);

    // Assert
    await aborted(mine.signal, t.signal);
    await aborted(leased.signal, t.signal);
    assert.ok(mine.signal.reason instanceof LeaseLostError);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    await assert.rejects(mine.container(SLEEP), mine.signal.reason);
    await left(scene, 0, t.signal);
  });
});
