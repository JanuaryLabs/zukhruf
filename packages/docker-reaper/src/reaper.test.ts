import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rename } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner } from './index.ts';
import { engineOfItsOwn, skipOwnEngine } from './testing/engine-of-its-own.ts';
import { engine, skip } from './testing/engine.ts';
import { IMAGE, IMAGES, SLEEP } from './testing/images.ts';
import { OWNER_LABEL, TEST_LABEL } from './testing/labels.ts';
import { traffic, volumeInUse } from './testing/objects.ts';
import { CREATE_EACH_KIND, STAY, owner } from './testing/owner-process.ts';
import { findReaper, ownerId, readTurns } from './testing/reapers.ts';
import { REAPER_ATTACH, relayTo } from './testing/relay.ts';
import { left, nextLine, objectsLeft } from './testing/waits.ts';

/** The path of a socket file that nobody listens on. */
async function deadSocket(directory: string) {
  const server = createServer().listen(join(directory, 'listening.sock'));
  await once(server, 'listening');
  const path = join(directory, 'dead.sock');
  // The end of the server removes only the name that it listened on.
  await rename(join(directory, 'listening.sock'), path);
  server.close();
  await once(server, 'close');
  return path;
}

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
      HostConfig: { NetworkMode: kept },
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

  test('shows no program in the list of containers', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });

    // Act
    const reaper = await findReaper(scene.docker, await mine.labels());

    // Assert
    const listed = await scene.containers();
    assert.equal(
      listed.find(({ Id }) => Id === reaper.id)?.Command,
      'sh /reaper.sh',
    );
  });

  void test.each(
    [
      [
        'reaches another engine',
        async (host: string) => [
          `${new URL(host).pathname}:/var/run/docker.sock`,
        ],
        /^\/var\/run\/docker\.sock: the socket reaches an engine that does not run this reaper$/m,
      ],
      [
        'is missing',
        async () => [],
        /^\/var\/run\/docker\.sock: .*bind source path does not exist/m,
      ],
      [
        'is a file that no engine listens on',
        async (_host: string, directory: string) => [
          `${await deadSocket(directory)}:/var/run/docker.sock`,
        ],
        /^\/var\/run\/docker\.sock: .*Cannot connect to the Docker daemon at unix:\/\/\/var\/run\/docker\.sock/m,
      ],
    ] as const,
    ([state, binds, result]) =>
      test(
        `whose socket ${state} is gone, and the call names each socket with its result`,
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
              binds: await binds(scene.docker.host, scratch.path),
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
            assert.match(error.message, result);
            assert.ok(error.message.includes(`\n${directory}/docker.sock: `));
            return true;
          });
          await left(own, 0, t.signal);
        },
      ),
  );

  test(
    'tries again only after its pauses while a volume stays in use and other containers go',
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
      const { volume } = await volumeInUse(own.docker, Labels, scene.labels);
      const reaper = await findReaper(own.docker, Labels);
      await using others = traffic(own.docker, scene.labels);

      // Act
      await mine[Symbol.asyncDispose]();

      // Assert
      const before = others.gone();
      const turns: string[] = [];
      // Another container has gone before the last pause, however slow the
      // engine is, so the reaper had its event (#9810).
      let othersWent = false;
      for await (const line of readTurns(reaper, t.signal)) {
        if (turns.push(line) >= 4 && othersWent) break;
        othersWent = others.gone() > before;
      }
      assert.deepEqual(
        turns,
        turns.map(
          (_, turn) => `volume/${volume.name} left, again in ${2 ** turn} s`,
        ),
      );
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

  test('does its work beside another reaper of its owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const Labels = await mine.labels();
    await scene.docker.volumes.create({ Labels });
    const first = await findReaper(scene.docker, Labels);
    const { Config, HostConfig } = await first.inspect();
    const program = await first.exec(
      { Cmd: ['cat', '/reaper.sh'] },
      { signal: t.signal },
    );
    const second = await scene.docker.containers.create({
      Image: IMAGES.reaper,
      Entrypoint: ['sh'],
      Cmd: ['/reaper.sh'],
      Env: [`OWNER=${ownerId(Labels)}`],
      Labels: Config?.Labels ?? {},
      HostConfig: { Mounts: HostConfig?.Mounts ?? [] },
    });
    await second.writeFiles([{ path: '/reaper.sh', data: program.output }]);
    await second.start();
    for await (const { data } of second.followLogs({ signal: t.signal })) {
      assert.equal(data.toString(), 'ready\n');
      break;
    }
    await first.remove({ force: true });

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    await objectsLeft(scene, [], t.signal);
    await left(scene, 0, t.signal);
  });

  test(
    'removes the rest while the removals of a container and of a volume never get an answer',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      // This engine has no socket at the usual path, so the reaper gets the relay too.
      await using relay = await relayTo(own.docker.host, directory);
      await using docker = await relay.connect();
      const mine = new DockerOwner({
        docker,
        images: IMAGES,
        clock: globalThis,
      });
      const Labels = await mine.labels();
      const reaper = await findReaper(own.docker, Labels);
      const container = await own.docker.containers.create({
        Image: IMAGE,
        Labels,
      });
      await container.commit();
      await own.docker.networks.create({ Name: 'reaper-network', Labels });
      const silent = await own.docker.volumes.create({ Labels });
      const { user } = await volumeInUse(own.docker, Labels, scene.labels);
      const filters = {
        label: [`${OWNER_LABEL}=${ownerId(Labels)}`],
      };
      const objects = async () => [
        ...(await own.docker.volumes.list({ filters })),
        ...(await own.docker.networks.list({ filters })),
        ...(await own.docker.images.list({ filters })),
      ];
      assert.equal((await objects()).length, 4);
      relay.keepBack(`/containers/${container.id}?`);
      relay.keepBack(`/volumes/${silent.name}`);

      // Act
      await mine[Symbol.asyncDispose]();
      await relay.seen;
      for await (const _ of readTurns(reaper, t.signal)) {
        await user.remove();
        break;
      }

      // Assert
      await objectsLeft({ objects }, [], t.signal);
      // The reaper still waits for the two answers.
      await left(own, 1, t.signal);
      assert.equal((await reaper.inspect()).State?.Running, true);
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
    'asks the engine for its images once, and removes the one of its owner',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      // This engine has no socket at the usual path, so the reaper gets the relay too.
      await using relay = await relayTo(own.docker.host, directory);
      await using docker = await relay.connect();
      const mine = new DockerOwner({
        docker,
        images: IMAGES,
        clock: globalThis,
      });
      const Labels = await mine.labels();
      const container = await own.docker.containers.create({
        Image: IMAGE,
        Labels,
      });
      await container.commit();
      const filters = { label: [OWNER_LABEL] };
      assert.equal((await own.docker.images.list({ filters })).length, 1);
      // Holds nothing back, so that the relay only counts the lists.
      relay.pass();
      relay.keepBack('/images/json');

      // Act
      await mine[Symbol.asyncDispose]();
      await left(own, 0, t.signal);

      // Assert
      assert.equal(relay.kept(), 1);
      assert.deepEqual(await own.docker.images.list({ filters }), []);
    },
  );

  test(
    'does not keep a process running that disposed nothing, while the engine answers no removal',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using relay = await relayTo(scene.docker.host);
      relay.keepBack('DELETE /');

      // Act
      await using child = await owner(
        'await owner.labels();',
        scene,
        t.signal,
        { DOCKER_HOST: relay.host },
      );

      // Assert
      assert.equal((await child.ended).exitCode, 0);
      await left(scene, 0, t.signal);
    },
  );

  test(
    'removes everything when the owner dies while a live-restore engine is down',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using own = await engineOfItsOwn(scene, {}, t.signal);
      await using child = await owner(
        `${CREATE_EACH_KIND}
         const { container } = await owner.container(${JSON.stringify(SLEEP)});
         await container.start(); console.log('started'); ${STAY}`,
        scene,
        t.signal,
        { DOCKER_HOST: own.docker.host },
      );
      await child.lines()[Symbol.asyncIterator]().next();
      const filters = { label: [`${TEST_LABEL}=${scene.run}`] };
      const objects = async () => [
        ...(await own.docker.volumes.list({ filters })),
        ...(await own.docker.networks.list({ filters })),
        ...(await own.docker.images.list({ filters })),
      ];
      assert.equal((await objects()).length, 3);
      assert.equal((await own.containers()).length, 6);

      // Act
      await own.kill();
      child.signal('SIGKILL');
      await child.ended;
      await own.boot();

      // Assert
      await left(own, 0, t.signal);
      assert.deepEqual(await objects(), []);
    },
  );
});
