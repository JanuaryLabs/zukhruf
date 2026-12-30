import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { ImageNotFoundError } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner, LeaseLostError } from './index.ts';
import { engine, skip } from './testing/engine.ts';
import { IMAGES, SLEEP } from './testing/images.ts';
import { OWNER_LABEL } from './testing/labels.ts';
import { removeOutside } from './testing/objects.ts';
import { CREATE_EACH_KIND, STAY, owner } from './testing/owner-process.ts';
import { findReaper, nextReaper, reaperImage } from './testing/reapers.ts';
import { relayTo } from './testing/relay.ts';
import { aborted, left, nextLine, objectsLeft } from './testing/waits.ts';

describe('a reaper that ends while its owner lives', () => {
  test('because somebody removes it has a successor, which removes the objects after a SIGKILL', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using child = await owner(
      `${CREATE_EACH_KIND} console.log(Labels[${JSON.stringify(OWNER_LABEL)}]); ${STAY}`,
      scene,
      t.signal,
    );
    const id = await nextLine(child.lines()[Symbol.asyncIterator]());
    const Labels = { [OWNER_LABEL]: id };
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
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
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
    'after it ran for 10 s begins the count of the failures again',
    { skip },
    async (t) => {
      // Arrange
      const pauses: number[] = [];
      let now = 0;
      const clock = {
        setTimeout: (callback: () => void, ms: number) => {
          pauses.push(ms);
          return setTimeout(callback);
        },
        clearTimeout: (timer: NodeJS.Timeout) => {
          clearTimeout(timer);
        },
        performance: { now: () => now },
      };
      await using scene = await engine(t.signal);
      await using relay = await relayTo(scene.docker.host);
      await using docker = await relay.connect();
      await using mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
        clock,
      });
      const Labels = await mine.labels();
      const reapers = [(await findReaper(scene.docker, Labels)).id];
      const limit = AbortSignal.any([t.signal, mine.signal]);
      /** Removes the last reaper after it ran for `ran` ms, and waits for the next one. */
      const replace = async (ran: number) => {
        const last = reapers.at(-1) ?? '';
        // The owner counts from here: it waits for the end of this reaper.
        await relay.sent(
          `/containers/${last}/wait?condition=not-running`,
          limit,
        );
        now += ran;
        await removeOutside(scene.docker, last);
        reapers.push(
          (await nextReaper(scene.docker, Labels, reapers, limit)).id,
        );
      };

      // Act
      for (const ran of [9_999, 9_999, 10_000, 9_999, 9_999])
        await replace(ran);

      // Assert: three early ends in a row would end the owner.
      assert.deepEqual(pauses, [1_000, 2_000, 1_000, 2_000]);
      assert.equal(mine.signal.aborted, false);
      assert.deepEqual(await mine.labels(), Labels);
    },
  );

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
    await using mine = new DockerOwner({
      ...scene,
      images: image.images,
      clock: globalThis,
    });
    const leased = await mine.container(SLEEP);
    await leased.container.start();
    const first = await findReaper(scene.docker, await mine.labels());
    await image.take();
    const start = performance.now();

    // Act
    await removeOutside(scene.docker, first.id);

    // Assert
    await aborted(mine.signal, t.signal);
    const reason: unknown = mine.signal.reason;
    assert.ok(performance.now() - start >= 3000);
    assert.ok(reason instanceof LeaseLostError);
    assert.ok(reason.cause instanceof ImageNotFoundError);
    assert.ok(leased.signal.reason instanceof LeaseLostError);
    assert.equal(leased.signal.reason.cause, reason);
    await assert.rejects(mine.labels(), reason);
    await left(scene, 0, t.signal);
  });
});
