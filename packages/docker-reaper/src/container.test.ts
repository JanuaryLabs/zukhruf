import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { ImageNotFoundError } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner, LeaseLostError } from './index.ts';
import { engine, skip } from './testing/engine.ts';
import { IMAGE, IMAGES, SLEEP } from './testing/images.ts';
import { OWNER_LABEL } from './testing/labels.ts';
import { removeOutside } from './testing/objects.ts';
import { relayTo } from './testing/relay.ts';
import { aborted, left } from './testing/waits.ts';

describe('a container', () => {
  test('sees neither the processes of another container of its owner nor those of the host', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await using first = await mine.container({
      Image: IMAGE,
      Cmd: ['sleep', '601'],
    });
    await using second = await mine.container({
      Image: IMAGE,
      Cmd: ['sleep', '602'],
    });
    await first.container.start();
    await second.container.start();

    // Act
    const { stdout } = await first.container.exec({
      Cmd: ['ps', '-o', 'args'],
    });

    // Assert
    assert.match(stdout, /^sleep 601$/m);
    assert.doesNotMatch(stdout, /sleep 602/);
    assert.doesNotMatch(stdout, /node/);
  });

  test('has the labels of the options, then those of its body, then the one of its owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      docker: scene.docker,
      images: IMAGES,
      labels: { ...scene.labels, 'test.a': 'options', 'test.b': 'options' },
      clock: globalThis,
    });

    // Act
    await using leased = await mine.container({
      ...SLEEP,
      Labels: { 'test.b': 'body', [OWNER_LABEL]: 'body' },
      HostConfig: { Memory: 64 * 1024 * 1024 },
    });

    // Assert
    const inspected = await leased.container.inspect();
    const labels = inspected.Config?.Labels ?? {};
    assert.equal(labels['test.a'], 'options');
    assert.equal(labels['test.b'], 'body');
    const lease = await scene.docker.containers.inspect(
      labels[OWNER_LABEL] ?? '',
    );
    assert.equal(lease?.State?.Running, true);
    assert.equal(inspected.HostConfig?.Memory, 64 * 1024 * 1024);
    assert.equal(inspected.HostConfig.AutoRemove, true);
    assert.equal(inspected.State?.Status, 'created');
  });

  test('that exits by itself ends its lease while the process lives, with no loss', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await using leased = await mine.container({ Image: IMAGE, Cmd: ['true'] });

    // Act
    await leased.container.start();

    // Assert
    await left(scene, 2, t.signal);
    assert.equal(leased.signal.aborted, false);
    assert.equal(mine.signal.aborted, false);
  });

  void test.each([['runs'], ['never started']] as const, ([state]) =>
    test(`that ${state} is gone after its disposal, and its lease ends with no loss`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using mine = new DockerOwner({
        ...scene,
        images: IMAGES,
        clock: globalThis,
      });
      const leased = await mine.container(SLEEP);
      if (state === 'runs') await leased.container.start();

      // Act
      await leased[Symbol.asyncDispose]();

      // Assert
      assert.equal(
        await scene.docker.containers.find(leased.container.id),
        undefined,
      );
      await left(scene, 2, t.signal);
      assert.equal(leased.signal.aborted, false);
    }),
  );

  test('whose lease somebody removes ends with LeaseLostError, and another one runs on', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await using cut = await mine.container(SLEEP);
    await using other = await mine.container(SLEEP);
    await cut.container.start();
    await other.container.start();
    const { HostConfig } = await cut.container.inspect();

    // Act
    await removeOutside(
      scene.docker,
      HostConfig?.PidMode?.replace('container:', ''),
    );

    // Assert
    await aborted(cut.signal, t.signal);
    assert.ok(cut.signal.reason instanceof LeaseLostError);
    // The other container with its lease, and the lease of the owner with its reaper.
    await left(scene, 4, t.signal);
    const { State } = await other.container.inspect();
    assert.equal(State?.Running, true);
    assert.equal(other.signal.aborted, false);
    assert.equal(mine.signal.aborted, false);
  });

  test('whose image is missing rejects with ImageNotFoundError, and leaves no lease of its own', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });

    // Act
    const creating = mine.container({ Image: `missing:${scene.run}` });

    // Assert
    await assert.rejects(creating, ImageNotFoundError);
    await left(scene, 2, t.signal);
  });

  test(
    'whose caller aborts during the create is removed when it comes',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using relay = await relayTo(scene.docker.host);
      relay.keepBack('"PidMode":"container:');
      await using docker = await relay.connect();
      await using mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
        clock: globalThis,
      });
      const controller = new AbortController();
      const reason = new Error('the caller stopped waiting');
      const creating = mine.container(SLEEP, { signal: controller.signal });
      await relay.seen;
      assert.equal((await scene.containers()).length, 4);

      // Act
      controller.abort(reason);

      // Assert
      await assert.rejects(creating, reason);
      relay.pass();
      await left(scene, 2, t.signal);
      assert.equal(mine.signal.aborted, false);
    },
  );

  test('with firstProcess runs its program as process 1, and has no AutoRemove and no lease of its own', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });

    // Act
    await using leased = await mine.container(SLEEP, { firstProcess: true });

    // Assert
    await leased.container.start();
    const { stdout } = await leased.container.exec({
      Cmd: ['cat', '/proc/1/cmdline'],
    });
    assert.deepEqual(stdout.split('\0'), ['sleep', '600', '']);
    const { HostConfig } = await leased.container.inspect();
    assert.equal(HostConfig?.PidMode, '');
    assert.equal(HostConfig.AutoRemove, false);
    assert.equal((await scene.containers()).length, 3);
  });
});

describe('a container with firstProcess', () => {
  test('is gone after its own disposal with no loss, also when its owner is disposed later', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const leased = await mine.container(SLEEP, { firstProcess: true });
    await leased.container.start();

    // Act
    await leased[Symbol.asyncDispose]();

    // Assert
    assert.equal(
      await scene.docker.containers.find(leased.container.id),
      undefined,
    );
    await mine[Symbol.asyncDispose]();
    assert.equal(leased.signal.aborted, false);
  });
});
