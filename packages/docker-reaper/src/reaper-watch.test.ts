import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { ImageNotFoundError } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner, LeaseLostError } from './index.ts';
import { engine, skip } from './testing/engine.ts';
import { IMAGES, SLEEP } from './testing/images.ts';
import { OWNER_LABEL, REAPER_LABEL } from './testing/labels.ts';
import { removeOutside } from './testing/objects.ts';
import { CREATE_EACH_KIND, STAY, owner } from './testing/owner-process.ts';
import { findReaper, nextReaper, reaperImage } from './testing/reapers.ts';
import { relayTo } from './testing/relay.ts';
import { aborted, left, objectsLeft } from './testing/waits.ts';

describe('a reaper that ends while its owner lives', () => {
  test('because somebody removes it has a successor, which removes the objects after a SIGKILL', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using child = await owner(
      `${CREATE_EACH_KIND} console.log(Labels[${JSON.stringify(OWNER_LABEL)}]); ${STAY}`,
      scene,
      t.signal,
    );
    const { value } = await child.lines()[Symbol.asyncIterator]().next();
    const Labels = { [OWNER_LABEL]: String(value) };
    const first = await findReaper(scene.docker, Labels);

    // Act
    await removeOutside(scene.docker, first.id);
    await nextReaper(scene.docker, Labels, [first.id], t.signal);
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    await objectsLeft(scene, [], t.signal);
    await left(scene, 0, t.signal);
  });

  test('because its events broke is started again by the engine, and has no successor', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    const reaper = await findReaper(scene.docker, await mine.labels());

    // Act
    await reaper.exec({ Cmd: ['killall', 'docker'] });
    while (((await reaper.inspect()).RestartCount ?? 0) === 0)
      t.signal.throwIfAborted();
    while ((await reaper.inspect()).State?.Status !== 'running')
      t.signal.throwIfAborted();

    // Assert
    const again = await findReaper(scene.docker, await mine.labels());
    assert.equal(again.id, reaper.id);
    await left(scene, 2, t.signal);
  });

  test(
    'has a successor also after the connection of the owner to it was cut, which is no end of it',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using relay = await relayTo(scene.docker.host);
      await using docker = await relay.connect();
      await using mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
      });
      const Labels = await mine.labels();
      const first = await findReaper(scene.docker, Labels);

      // Act
      relay.cut(`/containers/${first.id}/wait`);
      await setTimeout(500);
      const afterCut = await findReaper(scene.docker, Labels);
      await removeOutside(scene.docker, first.id);
      await nextReaper(scene.docker, Labels, [first.id], t.signal);

      // Assert
      assert.equal(afterCut.id, first.id);
      assert.equal(mine.signal.aborted, false);
    },
  );

  test('leaves the owner able to create, and the next one removes what came in between', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using relay = await relayTo(scene.docker.host);
    await using docker = await relay.connect();
    const mine = new DockerOwner({ ...scene, docker, images: IMAGES });
    const before = await mine.labels();
    const first = await findReaper(scene.docker, before);
    // The create of the next one, so that there is none until pass().
    relay.keepBack(`"${REAPER_LABEL}"`, 'request');
    await removeOutside(scene.docker, first.id);
    await relay.seen;

    // Act
    const Labels = await mine.labels();
    await scene.docker.volumes.create({ Labels });
    await mine.container(SLEEP, { firstProcess: true });
    const between = await scene.docker.containers.list({
      filters: { label: [`${REAPER_LABEL}=${before[OWNER_LABEL]}`] },
    });
    relay.pass();
    await nextReaper(scene.docker, Labels, [first.id], t.signal);
    await mine[Symbol.asyncDispose]();

    // Assert
    assert.deepEqual(between, []);
    assert.deepEqual(Labels, before);
    await objectsLeft(scene, [], t.signal);
    await left(scene, 0, t.signal);
  });

  test('after it ran for 10 s begins the count of the failures again', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({ ...scene, images: IMAGES });
    const Labels = await mine.labels();
    const reapers = [await findReaper(scene.docker, Labels)];
    /** Removes the last reaper, and waits for the next one. */
    const replace = async () => {
      await removeOutside(scene.docker, reapers.at(-1)?.id);
      const before = reapers.map(({ id }) => id);
      reapers.push(await nextReaper(scene.docker, Labels, before, t.signal));
    };
    await replace();
    await replace();

    // Act
    await setTimeout(12_000);
    await replace();

    // Assert
    // Two early ends before the 12 s and two after them: three in a row would end the owner.
    await replace();
    await replace();
    assert.equal(mine.signal.aborted, false);
    assert.deepEqual(await mine.labels(), Labels);
  });

  test('and whose successors answer and then end at once ends the owner with the reason', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const image = reaperImage(scene);
    await image.give();
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(image.take);
    await using mine = new DockerOwner({ ...scene, images: image.images });
    const first = await findReaper(scene.docker, await mine.labels());
    const base = await scene.docker.containers.create({
      Image: IMAGES.reaper,
      Labels: scene.labels,
    });
    // It comes before the real shell on the PATH.
    await base.writeFiles([
      {
        path: '/usr/local/sbin/sh',
        mode: 0o755,
        data: '#!/bin/sh\necho ready\n',
      },
    ]);
    await base.commit({ reference: image.images.reaper });
    await base.remove();
    const start = performance.now();

    // Act
    await removeOutside(scene.docker, first.id);

    // Assert
    await aborted(mine.signal, t.signal);
    const { reason } = mine.signal;
    assert.ok(performance.now() - start >= 3000);
    assert.ok(reason instanceof LeaseLostError);
    assert.ok(Error.isError(reason.cause));
    assert.match(
      reason.cause.message,
      /^The reaper ended \d+\.\d s after its answer, with exit code 0\.$/,
    );
    await left(scene, 0, t.signal);
  });

  test('and whose successor fails three times in a row ends the owner with the reason', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const image = reaperImage(scene);
    await image.give();
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      if (await scene.docker.images.inspect(image.images.reaper))
        await image.take();
    });
    await using mine = new DockerOwner({ ...scene, images: image.images });
    const leased = await mine.container(SLEEP);
    await leased.container.start();
    const first = await findReaper(scene.docker, await mine.labels());
    await image.take();
    const start = performance.now();

    // Act
    await removeOutside(scene.docker, first.id);

    // Assert
    await aborted(mine.signal, t.signal);
    const { reason } = mine.signal;
    assert.ok(performance.now() - start >= 3000);
    assert.ok(reason instanceof LeaseLostError);
    assert.ok(reason.cause instanceof ImageNotFoundError);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    assert.equal(leased.signal.reason.cause, reason);
    await assert.rejects(mine.labels(), reason);
    await left(scene, 0, t.signal);
  });
});
