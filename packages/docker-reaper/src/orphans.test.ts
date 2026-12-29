import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { DockerLeases } from '@zukhruf/docker-lease';
import { test } from '@zukhruf/parameterized-test';

import { engineOfItsOwn, skipOwnEngine } from './testing/engine-of-its-own.ts';
import { type Scene, engine } from './testing/engine.ts';
import { IMAGE, SLEEP } from './testing/images.ts';
import {
  LEASE_LABEL,
  OWNER_LABEL,
  OWNER_LEASE_LABEL,
} from './testing/labels.ts';
import { container, volume } from './testing/objects.ts';
import { endedOwner, reap } from './testing/orphans.ts';
import { CREATE_EACH_KIND, STAY, owner } from './testing/owner-process.ts';
import { findReaper } from './testing/reapers.ts';
import { left, nextLine } from './testing/waits.ts';

describe('the reaper of another owner', () => {
  test(
    'removes what an owner left whose process and reaper were killed',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using own = await engineOfItsOwn(scene, {}, t.signal);
      await using child = await owner(
        `${CREATE_EACH_KIND}
             const { container } = await owner.container(${JSON.stringify(SLEEP)});
             await container.start(); console.log(Labels[${JSON.stringify(OWNER_LABEL)}]); ${STAY}`,
        scene,
        t.signal,
        { DOCKER_HOST: own.docker.host },
      );
      const id = await nextLine(child.lines()[Symbol.asyncIterator]());
      const reaper = await findReaper(own.docker, {
        [OWNER_LABEL]: id,
      });
      // A process that runs would start a new reaper.
      child.signal('SIGSTOP');
      await reaper.kill();
      child.signal('SIGKILL');
      await child.ended;
      // The container that never started, the one with firstProcess and the reaper.
      await left(own, 3, t.signal);

      const filters = { label: [OWNER_LABEL] };
      const objects = async () => [
        ...(await own.docker.volumes.list({ filters })),
        ...(await own.docker.networks.list({ filters })),
        ...(await own.docker.images.list({ filters })),
      ];
      assert.equal((await objects()).length, 3);

      // Act
      // More than one, because on a slow engine the first can end before it
      // started the one for the killed owner.
      while ((await own.containers()).length > 0)
        await reap({ docker: own.docker, labels: {} }, t.signal);

      // Assert
      assert.deepEqual(await objects(), []);
    },
  );

  void test.each(
    [
      [
        'a volume of an owner that lives and has no reaper',
        async (scene: Scene) => {
          const lease = await new DockerLeases({
            ...scene,
            image: IMAGE,
          }).hold();
          return volume(scene, { [OWNER_LABEL]: lease.id });
        },
      ],
      [
        'a lease of somebody else that never started',
        async (scene: Scene) =>
          (await container(scene, { [LEASE_LABEL]: 'exec' })).stays,
      ],
      [
        'a lease of an owner that runs and that no exec holds yet',
        async (scene: Scene) => {
          const lease = await container(scene, {
            [OWNER_LEASE_LABEL]: 'true',
            [LEASE_LABEL]: 'exec',
          });
          await lease.created.start();
          return lease.stays;
        },
      ],
    ] as const,
    ([what, arrange]) =>
      test(`leaves ${what}, and removes an orphan beside it`, async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        const stays = await arrange(scene);
        const orphanStays = await volume(scene, {
          [OWNER_LABEL]: endedOwner(),
        });

        // Act
        // One reaper can end before its turn comes to this orphan, because the
        // engine also has the orphans of the tests that run beside this one.
        while (await orphanStays()) await reap(scene, t.signal);

        // Assert
        assert.equal(await stays(), true);
      }),
  );
});
