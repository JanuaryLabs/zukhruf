import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { ImageNotFoundError } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner, LeaseLostError } from './index.ts';
import { engine } from './testing/engine.ts';
import { SLEEP } from './testing/images.ts';
import { OWNER_LABEL } from './testing/labels.ts';
import { removeOutside } from './testing/objects.ts';
import { CREATE_EACH_KIND, STAY, owner } from './testing/owner-process.ts';
import { findReaper, nextReaper, reaperImage } from './testing/reapers.ts';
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
