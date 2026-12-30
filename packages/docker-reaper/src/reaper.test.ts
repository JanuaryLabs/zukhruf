import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner } from './index.ts';
import { engineOfItsOwn, skipOwnEngine } from './testing/engine-of-its-own.ts';
import { engine, skip } from './testing/engine.ts';
import { IMAGES, SLEEP } from './testing/images.ts';
import { OWNER_LABEL } from './testing/labels.ts';
import { traffic, volumeInUse } from './testing/objects.ts';
import { CREATE_EACH_KIND, STAY, owner } from './testing/owner-process.ts';
import { findReaper, readTurns } from './testing/reapers.ts';
import { REAPER_ATTACH, relayTo } from './testing/relay.ts';
import { left, nextLine, objectsLeft } from './testing/waits.ts';

describe('the reaper of an owner', () => {
  void test.each(
    [
      ['a SIGKILL of the process', 'SIGKILL'],
      ['the disposal in a process that lives on', 'SIGUSR2'],
    ] as const,
    ([end, signal]) =>
      test(`removes what has the labels after ${end}, then itself, and leaves the volume of another owner`, async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        await using other = new DockerOwner({
          ...scene,
          images: IMAGES,
          clock: globalThis,
        });
        const kept = await scene.docker.volumes.create({
          Labels: await other.labels(),
        });
        await using child = await owner(
          `process.on('SIGUSR2', () => owner[Symbol.asyncDispose]());
           ${CREATE_EACH_KIND} console.log('created'); ${STAY}`,
          scene,
          t.signal,
        );
        await child.lines()[Symbol.asyncIterator]().next();
        assert.equal((await scene.objects()).length, 4);

        // Act
        child.signal(signal);

        // Assert
        await objectsLeft(scene, [kept.name], t.signal);
        // The lease of the other owner, and its reaper.
        await left(scene, 2, t.signal);
        child.signal('SIGKILL');
        assert.equal((await child.ended).signal, 'SIGKILL');
      }),
  );

  test('removes the network of a killed owner at once from a container of another owner, which keeps running on the network of an owner that lives', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using living = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const kept = `reaper-kept-${scene.run}`;
    const killed = `reaper-killed-${scene.run}`;
    await scene.docker.networks.create({
      Name: kept,
      Labels: await living.labels(),
    });
    const foreign = await scene.docker.containers.create({
      ...SLEEP,
      Labels: scene.labels,
      HostConfig: { ...scene.withProcess, NetworkMode: kept },
    });
    await foreign.start();
    await using child = await owner(
      `const network = await docker.networks.create({ Name: '${killed}', Labels: await owner.labels() });
       const own = await owner.container(${JSON.stringify({ ...SLEEP, HostConfig: { NetworkMode: killed } })});
       await own.container.start();
       await network.connect(await docker.containers.find('${foreign.id}'));
       console.log('connected'); ${STAY}`,
      scene,
      t.signal,
    );
    await child.lines()[Symbol.asyncIterator]().next();
    const observed = async () => {
      const { State, NetworkSettings } =
        (await scene.docker.containers.inspect(foreign.id)) ?? {};
      return {
        running: State?.Running,
        names: Object.keys(NetworkSettings?.Networks ?? {}).toSorted(),
      };
    };
    assert.deepEqual(await observed(), {
      running: true,
      names: [kept, killed].toSorted(),
    });

    // Act
    child.signal('SIGKILL');

    // Assert
    await objectsLeft(scene, [kept], t.signal);
    // The other container, and the lease of the owner that lives with its reaper.
    await left(scene, 3, t.signal);
    assert.deepEqual(await observed(), { running: true, names: [kept] });
    assert.deepEqual(await scene.objects(), [kept]);
  });

  test('answers before the labels are given', { skip }, async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using relay = await relayTo(scene.docker.host);
    relay.keepBack(REAPER_ATTACH, 'output');
    await using docker = await relay.connect();
    await using mine = new DockerOwner({
      docker,
      images: IMAGES,
      labels: scene.labels,
      clock: globalThis,
    });
    let given = false;

    // Act
    const labels = mine.labels().finally(() => {
      given = true;
    });
    await relay.seen;

    // Assert
    assert.equal(given, false);
    relay.pass();
    const { [OWNER_LABEL]: lease = '', ...rest } = await labels;
    assert.deepEqual(rest, scene.labels);
    const { State } = (await scene.docker.containers.inspect(lease)) ?? {};
    assert.equal(State?.Running, true);
  });

  test(
    'whose socket reaches another engine is gone, and the call names each socket with its result',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      // The path of the client is not a path of this engine.
      await using own = await engineOfItsOwn(
        scene,
        {
          directory,
          mountedAt: '/engine',
          binds: [
            `${new URL(scene.docker.host).pathname}:/var/run/docker.sock`,
          ],
        },
        t.signal,
      );
      await using mine = new DockerOwner({
        ...own,
        images: IMAGES,
        clock: globalThis,
      });

      // Act
      const labels = mine.labels();

      // Assert
      await assert.rejects(labels, (error) => {
        assert.ok(Error.isError(error));
        assert.match(
          error.message,
          /^\/var\/run\/docker\.sock: the socket reaches an engine that does not run this reaper$/m,
        );
        assert.ok(error.message.includes(`\n${directory}/docker.sock: `));
        return true;
      });
      await left(own, 0, t.signal);
    },
  );

  test(
    'removes a volume that the engine creates after its client and the first look are gone',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      // No other reaper is on this engine, so none can remove the late volume as an orphan.
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      await using relay = await relayTo(own.docker.host, directory);
      await using child = await owner(
        `const Labels = await owner.labels();
         console.log(Labels[${JSON.stringify(OWNER_LABEL)}]);
         await docker.volumes.create({ Labels });`,
        scene,
        t.signal,
        { DOCKER_HOST: relay.host },
      );
      relay.keepBack('/volumes/create', 'request');
      const id = await nextLine(child.lines()[Symbol.asyncIterator]());
      const Labels = { [OWNER_LABEL]: id };
      await relay.seen;
      const early = await own.docker.volumes.create({ Labels });
      const volumes = () => own.docker.volumes.list();
      child.signal('SIGKILL');
      await child.ended;
      // The first look found this one, so the look is over once it is gone.
      while ((await own.docker.volumes.find(early.name)) !== undefined)
        t.signal.throwIfAborted();

      // Act
      relay.pass();

      // Assert
      while ((await volumes()).length === 0) t.signal.throwIfAborted();
      await left(own, 0, t.signal);
      assert.deepEqual(await volumes(), []);
    },
  );

  test(
    'removes a volume at the event of its last user while other containers go',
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
      const { volume, user } = await volumeInUse(
        own.docker,
        Labels,
        scene.labels,
      );
      const reaper = await findReaper(own.docker, Labels);
      await using _others = traffic(own.docker, scene.labels);
      await mine[Symbol.asyncDispose]();
      const turns: string[] = [];

      // Act
      for await (const line of readTurns(reaper, t.signal))
        // In the pause of 8 s, which a slow removal does not outlast.
        if (turns.push(line) === 4) await user.remove();

      // Assert
      assert.equal(
        turns.at(-1),
        `volume/${volume.name} left, again at the event: destroy ${user.id}`,
      );
      assert.equal(await own.docker.volumes.find(volume.name), undefined);
    },
  );
});
