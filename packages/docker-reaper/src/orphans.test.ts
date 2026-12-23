import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe } from 'node:test';

import { type Container, Docker } from '@zukhruf/docker';
import { DockerLeases } from '@zukhruf/docker-lease';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner } from './index.ts';
import { engineOfItsOwn, skipOwnEngine } from './testing/engine-of-its-own.ts';
import { type Scene, engine } from './testing/engine.ts';
import { IMAGE, IMAGES, SLEEP } from './testing/images.ts';
import {
  LEASE_LABEL,
  OWNER_LABEL,
  OWNER_LEASE_LABEL,
  REAPER_LABEL,
} from './testing/labels.ts';
import { container, volume } from './testing/objects.ts';
import { endedOwner, reap } from './testing/orphans.ts';
import { CREATE_EACH_KIND, STAY, owner } from './testing/owner-process.ts';
import { findReaper } from './testing/reapers.ts';
import { relayTo } from './testing/relay.ts';
import { left } from './testing/waits.ts';

describe('the reaper of another owner', () => {
  void test.each(
    [
      ['', false],
      [' and whose leases a live-restore engine kept through a restart', true],
    ] as const,
    ([restart, restarts]) =>
      test(
        `removes what an owner left whose process and reaper were killed${restart}`,
        { skip: skipOwnEngine },
        async (t) => {
          // Arrange
          await using scene = await engine(t.signal);
          await using scratch = await new TemporaryFiles().directory(
            'docker-reaper-',
          );
          await using own = await engineOfItsOwn(
            scene,
            { directory: join(scratch.path, 'engine') },
            t.signal,
          );
          await using child = await owner(
            `${CREATE_EACH_KIND}
             const { container } = await owner.container(${JSON.stringify(SLEEP)});
             await container.start(); console.log(Labels[${JSON.stringify(OWNER_LABEL)}]); ${STAY}`,
            scene,
            t.signal,
            { DOCKER_HOST: own.docker.host },
          );
          const id = (await child.lines()[Symbol.asyncIterator]().next()).value;
          const reaper = await findReaper(own.docker, {
            [OWNER_LABEL]: String(id),
          });
          // A process that runs would start a new reaper.
          child.signal('SIGSTOP');
          // The restart would start a reaper that is only stopped.
          if (restarts) await reaper.remove({ force: true });
          else await reaper.kill();
          if (restarts) await own.kill();
          child.signal('SIGKILL');
          await child.ended;
          if (restarts) await own.boot();
          // The container that never started and the one with firstProcess,
          // with the reaper, or with what the restart kept: the two leases and
          // the container of one of them.
          await left(own, restarts ? 5 : 3, t.signal);

          // Act
          await reap({ docker: own.docker, labels: {} }, t.signal);

          // Assert
          const filters = { label: [OWNER_LABEL] };
          await left(own, 0, t.signal);
          assert.deepEqual(await own.docker.volumes.list({ filters }), []);
          assert.deepEqual(await own.docker.networks.list({ filters }), []);
          assert.deepEqual(await own.docker.images.list({ filters }), []);
        },
      ),
  );

  test('removes a lease of an owner and a reaper that never started', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const lease = await container(scene, {
      [OWNER_LEASE_LABEL]: 'true',
      [LEASE_LABEL]: 'exec',
    });
    const reaper = await container(scene, { [REAPER_LABEL]: endedOwner() });

    // Act
    await reap(scene, t.signal);

    // Assert
    assert.equal(await lease.stays(), false);
    assert.equal(await reaper.stays(), false);
  });

  test('keeps the stopped reaper of an owner while a volume of that owner is in use', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const id = endedOwner();
    const reaper = await container(scene, { [REAPER_LABEL]: id });
    const { name } = await scene.docker.volumes.create({
      Labels: { ...scene.labels, [OWNER_LABEL]: id },
    });
    const user = await scene.docker.containers.create({
      ...SLEEP,
      Labels: scene.labels,
      HostConfig: {
        Mounts: [{ Type: 'volume', Source: name, Target: '/data' }],
      },
    });

    // Act
    await reap(scene, t.signal);
    const during = await reaper.stays();
    await user.remove();
    await reap(scene, t.signal);

    // Assert
    assert.equal(during, true);
    assert.equal(await reaper.stays(), false);
    assert.equal(await scene.docker.volumes.find(name), undefined);
  });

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
        'a volume of an owner that ended and whose reaper runs',
        async (scene: Scene) => {
          const id = endedOwner();
          const reaper = await container(scene, { [REAPER_LABEL]: id });
          await reaper.created.start();
          return volume(scene, { [OWNER_LABEL]: id });
        },
      ],
      [
        'a volume whose label has another protocol number',
        (scene: Scene) =>
          volume(scene, {
            [OWNER_LABEL.replace('v1', 'v2')]: endedOwner(),
          }),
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
        await reap(scene, t.signal);

        // Assert
        assert.equal(await orphanStays(), false);
        assert.equal(await stays(), true);
      }),
  );

  test(
    'ends soon after its own work while the removal of one orphan hangs, and that one does not keep the others',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      // This engine has no socket at the usual path, so each reaper gets the relay.
      await using relay = await relayTo(own.docker.host, directory);
      await using docker = await relay.connect();
      const at = { ...scene, docker: own.docker };
      // In the order of the ids, the one that hangs is always the first.
      const silent = await own.docker.volumes.create({
        Labels: { [OWNER_LABEL]: '0'.repeat(64) },
      });
      const otherStays = await volume(at, { [OWNER_LABEL]: 'f'.repeat(64) });
      const lease = await container(at, {
        [OWNER_LEASE_LABEL]: 'true',
        [LEASE_LABEL]: 'exec',
      });
      relay.keepBack(`/volumes/${silent.name}`, 'request');
      /** The end of an owner that left a volume, and of its reaper. */
      const ownerEnds = async () => {
        const mine = new DockerOwner({ docker, images: IMAGES });
        const Labels = await mine.labels();
        const { name } = await own.docker.volumes.create({ Labels });
        const reaper = await findReaper(own.docker, Labels);
        await mine[Symbol.asyncDispose]();
        while ((await own.docker.containers.find(reaper.id)) !== undefined)
          t.signal.throwIfAborted();
        assert.equal(await own.docker.volumes.find(name), undefined);
      };

      // Act
      while ((await otherStays()) || (await lease.stays()))
        await Promise.all([ownerEnds(), ownerEnds(), ownerEnds()]);

      // Assert
      await relay.seen;
      assert.ok(await own.docker.volumes.find(silent.name));
      await left(own, 0, t.signal);
    },
  );

  test(
    'leaves what the engine gives no answer about, and removes an orphan beside it',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      await using own = await engineOfItsOwn(
        scene,
        { directory: join(scratch.path, 'engine') },
        t.signal,
      );
      const [noOwner, noReaper, orphan] = [
        endedOwner(),
        endedOwner(),
        endedOwner(),
      ] as const;
      const names = await Promise.all(
        [noOwner, noReaper, orphan].map(
          async (id) =>
            (await own.docker.volumes.create({ Labels: { [OWNER_LABEL]: id } }))
              .name,
        ),
      );
      const base: Container = await own.docker.containers.create({
        Image: IMAGES.reaper,
      });
      // It comes before the real CLI on the PATH, and fails for one look at each of two owners.
      await base.writeFiles([
        {
          path: '/usr/local/sbin/docker',
          mode: 0o755,
          data: `#!/bin/sh
case "$*" in *"id=${noOwner}"* | *"${REAPER_LABEL}=${noReaper}"*) exit 1 ;; esac
exec /usr/local/bin/docker "$@"
`,
        },
      ]);
      await base.commit({ reference: 'reaper:fails' });

      // Act
      await reap({ docker: own.docker, labels: {} }, t.signal, {
        ...IMAGES,
        reaper: 'reaper:fails',
      });

      // Assert
      const volumes = await own.docker.volumes.list();
      assert.deepEqual(
        volumes.map(({ Name }) => Name).toSorted(),
        names.slice(0, 2).toSorted(),
      );
    },
  );
});
