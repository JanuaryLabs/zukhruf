import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import type { Container } from '@zukhruf/docker';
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
import { container, volume, volumeInUse } from './testing/objects.ts';
import { endedOwner, killedOwner, reap } from './testing/orphans.ts';
import { CREATE_EACH_KIND, STAY, owner } from './testing/owner-process.ts';
import { findReaper, readTurns, watchActions } from './testing/reapers.ts';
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
          await using own = await engineOfItsOwn(scene, {}, t.signal);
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
    // More than one, because the engine also has the orphans of other tests.
    while ((await lease.stays()) || (await reaper.stays()))
      await reap(scene, t.signal);

    // Assert
    await left(scene, 0, t.signal);
  });

  test(
    'replaces the reaper that stopped with a report, and the new one removes a volume at the end of its user',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using own = await engineOfItsOwn(scene, {}, t.signal);
      const mine = new DockerOwner({
        ...own,
        images: IMAGES,
        clock: globalThis,
      });
      const Labels = await mine.labels();
      const { volume: used, user } = await volumeInUse(own.docker, Labels, {});
      const stopped = await findReaper(own.docker, Labels);
      await mine[Symbol.asyncDispose]();
      await readTurns(stopped, t.signal).next();
      // Its timer sends this signal to it after 10 minutes.
      await stopped.kill('SIGALRM');
      await stopped.wait({ signal: t.signal });
      const { output } = await stopped.logs();
      assert.ok(output.includes(`volume/${used.name}: `), output);

      // Act
      await reap({ docker: own.docker, labels: {} }, t.signal);

      // Assert
      assert.equal(await own.docker.containers.find(stopped.id), undefined);
      // No other reaper is on the engine now, so only this one can try again.
      const turns = readTurns(await findReaper(own.docker, Labels), t.signal);
      assert.equal(
        (await turns.next()).value,
        `volume/${used.name} left, again in 1 s`,
      );
      await user.remove();
      await left(own, 0, t.signal);
      assert.deepEqual(await own.docker.volumes.list(), []);
    },
  );

  test(
    'tries a volume of a killed owner again and removes it after the end of its user, with no other reaper on the engine',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using own = await engineOfItsOwn(scene, {}, t.signal);
      const Labels = await killedOwner(own.docker, '', t.signal);
      const { volume: used, user } = await volumeInUse(own.docker, Labels, {});
      await reap({ docker: own.docker, labels: {} }, t.signal);
      const reaper = await findReaper(own.docker, Labels);
      await left(own, 2, t.signal);

      // Act
      const { value: turn } = await readTurns(reaper, t.signal).next();
      await user.remove();

      // Assert
      assert.equal(turn, `volume/${used.name} left, again in 1 s`);
      await left(own, 0, t.signal);
      assert.deepEqual(await own.docker.volumes.list(), []);
    },
  );

  test(
    'starts one reaper for an owner that another reaper finds at the same moment',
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
      const id = endedOwner();
      await own.docker.volumes.create({ Labels: { [OWNER_LABEL]: id } });
      const owners = [
        new DockerOwner({ docker, images: IMAGES, clock: globalThis }),
        new DockerOwner({ docker, images: IMAGES, clock: globalThis }),
      ];
      for (const one of owners) await one.labels();
      using reapers = await watchActions(own.docker, `${REAPER_LABEL}=${id}`);
      // The answers to the look for a reaper of the dead owner.
      relay.keepBack(encodeURIComponent(`${REAPER_LABEL}=${id}`));

      // Act
      for (const one of owners) await one[Symbol.asyncDispose]();
      while (relay.kept() < 2) {
        t.signal.throwIfAborted();
        await setImmediate();
      }
      relay.pass();

      // Assert
      await reapers.until('destroy', 1, t.signal);
      await left(own, 0, t.signal);
      // One can replace the reaper that the other created and did not start yet
      // (the test below), but only one starts.
      assert.equal(reapers.count('start'), 1);
      assert.deepEqual(await own.docker.volumes.list(), []);
    },
  );

  test(
    'replaces the reaper that another reaper created and did not start yet, and only one starts',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      await using relay = await relayTo(own.docker.host, directory);
      await using docker = await relay.connect();
      const id = endedOwner();
      await own.docker.volumes.create({ Labels: { [OWNER_LABEL]: id } });
      const first = new DockerOwner({
        docker,
        images: IMAGES,
        clock: globalThis,
      });
      const second = new DockerOwner({
        docker,
        images: IMAGES,
        clock: globalThis,
      });
      for (const one of [first, second]) await one.labels();
      using reapers = await watchActions(own.docker, `${REAPER_LABEL}=${id}`);
      // The copy of the program into a new reaper, between its create and its start.
      relay.keepBack('/archive', 'request');

      // Act
      await first[Symbol.asyncDispose]();
      await reapers.until('create', 1, t.signal);
      await relay.seen;
      await second[Symbol.asyncDispose]();
      await reapers.until('create', 2, t.signal);
      relay.pass();

      // Assert
      await reapers.until('destroy', 2, t.signal);
      await left(own, 0, t.signal);
      assert.equal(reapers.count('start'), 1);
      assert.deepEqual(await own.docker.volumes.list(), []);
    },
  );

  test(
    'starts none for an owner whose reaper removed everything and itself during the look',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      await using relay = await relayTo(own.docker.host, directory);
      await using docker = await relay.connect();
      const id = endedOwner();
      const last = await own.docker.volumes.create({
        Labels: { [OWNER_LABEL]: id },
      });
      using reapers = await watchActions(own.docker, `${REAPER_LABEL}=${id}`);
      // The engine gets the look for a reaper of that owner only at pass().
      relay.keepBack(encodeURIComponent(`${REAPER_LABEL}=${id}`), 'request');

      // Act
      const reaping = reap({ docker, labels: {} }, t.signal);
      await relay.seen;
      await last.remove();
      relay.pass();

      // Assert
      await reaping;
      await left(own, 0, t.signal);
      assert.equal(reapers.count('create'), 0);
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
        // One reaper can end before its turn comes to this orphan, because the
        // engine also has the orphans of the tests that run beside this one.
        while (await orphanStays()) await reap(scene, t.signal);

        // Assert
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
        const mine = new DockerOwner({
          docker,
          images: IMAGES,
          clock: globalThis,
        });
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
      // The one reaper of the volume that hangs.
      await left(own, 1, t.signal);
    },
  );

  test(
    'ends soon after its own work while the engine gives no answer about an owner, and starts a reaper for the owner after it',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      await using relay = await relayTo(own.docker.host, directory);
      await using docker = await relay.connect();
      // In the order of the ids, the one without an answer comes first.
      const id = '0'.repeat(64);
      const { name } = await own.docker.volumes.create({
        Labels: { [OWNER_LABEL]: id },
      });
      await own.docker.volumes.create({
        Labels: { [OWNER_LABEL]: 'f'.repeat(64) },
      });
      relay.keepBack(encodeURIComponent(`${REAPER_LABEL}=${id}`));

      // Act
      await reap({ docker, labels: {} }, t.signal);

      // Assert
      await relay.seen;
      await left(own, 0, t.signal);
      const volumes = await own.docker.volumes.list();
      assert.deepEqual(
        volumes.map(({ Name }) => Name),
        [name],
      );
    },
  );

  test(
    'removes a volume of a dead owner while the list of images gets no answer, and the image of another one after the answer',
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
      const id = endedOwner();
      const source = await own.docker.containers.create({
        Image: IMAGE,
        Labels: { [OWNER_LABEL]: id },
      });
      await source.commit();
      await source.remove();
      await own.docker.volumes.create({
        Labels: { [OWNER_LABEL]: endedOwner() },
      });
      const mine = new DockerOwner({
        docker,
        images: IMAGES,
        clock: globalThis,
      });
      await mine.labels();
      using reapers = await watchActions(own.docker, `${REAPER_LABEL}=${id}`);
      relay.keepBack('/images/json');

      // Act
      await mine[Symbol.asyncDispose]();
      await relay.seen;
      while ((await own.docker.volumes.list()).length > 0)
        t.signal.throwIfAborted();
      const before = reapers.count('create');
      relay.pass();

      // Assert
      await reapers.until('destroy', 1, t.signal);
      await left(own, 0, t.signal);
      assert.equal(before, 0);
      // The reaper of the volume's owner can find this one too. It can then
      // replace a reaper that was created and not started, but only one starts.
      assert.equal(reapers.count('start'), 1);
      const filters = { label: [OWNER_LABEL] };
      assert.deepEqual(await own.docker.images.list({ filters }), []);
    },
  );

  test(
    'leaves what the engine gives no answer about, and removes an orphan beside it',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using own = await engineOfItsOwn(scene, {}, t.signal);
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
      // The container that the image comes from.
      await left(own, 1, t.signal);
      const volumes = await own.docker.volumes.list();
      assert.deepEqual(
        volumes.map(({ Name }) => Name).toSorted(),
        names.slice(0, 2).toSorted(),
      );
    },
  );
});
