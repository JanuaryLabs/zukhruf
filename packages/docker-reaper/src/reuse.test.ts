import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner, LeaseLostError, NameTakenError } from './index.ts';
import { engineOfItsOwn, skipOwnEngine } from './testing/engine-of-its-own.ts';
import { engine } from './testing/engine.ts';
import { IMAGES, SLEEP } from './testing/images.ts';
import {
  KEEPER_NAME,
  findKeeper,
  gone,
  readName,
  retired,
} from './testing/keepers.ts';
import { KEEPER_LABEL, REQUEST_LABEL, SHARED_LABEL } from './testing/labels.ts';
import { container, removeOutside } from './testing/objects.ts';
import { endedOwner, reap } from './testing/orphans.ts';
import { STAY, owner } from './testing/owner-process.ts';
import { relayTo } from './testing/relay.ts';
import { sh } from './testing/shared-server.ts';
import { aborted, left } from './testing/waits.ts';

/** The id of the container that a process with this body shares, once it started it. */
const SHARE = `
  const use = await owner.reuse(body);
  await use.container.start();
  console.log(use.container.id);`;

describe('a shared container', () => {
  test('is one for all processes that ask for the same body, and ends with the last of them after a SIGKILL', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    // The body of this test only, so that no other test shares it.
    const Env = [`RUN=${scene.run}`];
    const body = {
      ...SLEEP,
      Env,
      HostConfig: { Memory: 2 ** 26, Init: false },
    };
    const reordered = {
      HostConfig: { Init: false, Memory: 2 ** 26 },
      Env,
      Cmd: SLEEP.Cmd,
      Image: SLEEP.Image,
    };
    const start = (request: object) =>
      owner(
        `const body = ${JSON.stringify(request)}; ${SHARE} ${STAY}`,
        scene,
        t.signal,
      );
    await using first = await start(body);
    await using second = await start(reordered);
    const [one, two] = await Promise.all(
      [first, second].map(async (child) =>
        String((await child.lines()[Symbol.asyncIterator]().next()).value),
      ),
    );

    // Act
    first.signal('SIGKILL');
    await first.ended;
    // The two leases of the first process and its reaper.
    await left(scene, 5, t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const third = await mine.reuse(body);
    await using other = await mine.reuse({ ...body, Env: [...Env, 'A=1'] });
    second.signal('SIGKILL');
    await second.ended;
    const { State } = await third.container.inspect();
    await third[Symbol.asyncDispose]();

    // Assert
    assert.equal(one, two);
    assert.equal(third.container.id, one);
    assert.notEqual(other.container.id, one);
    assert.equal(State?.Status, 'running');
    assert.equal(third.signal.aborted, false);
    await gone(scene.docker, third.container, t.signal);
    assert.equal(other.signal.aborted, false);
  });

  test('ends when its only user disposes its use', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const use = await mine.reuse({ ...SLEEP, Labels: scene.labels });
    await use.container.start();

    // Act
    await use[Symbol.asyncDispose]();

    // Assert
    await gone(scene.docker, use.container, t.signal);
  });

  test('that lost its keeper ends, and the signal of each user aborts', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using a = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await using b = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const body = { ...SLEEP, Labels: scene.labels };
    const uses = await Promise.all([a.reuse(body), b.reuse(body)]);
    await uses[0].container.start();
    await uses[1].container.start();

    // Act
    await (await findKeeper(scene.docker, uses[0].container)).kill();

    // Assert
    assert.equal(uses[0].container.id, uses[1].container.id);
    for (const { signal } of uses) {
      await aborted(signal, t.signal);
      assert.ok(signal.reason instanceof LeaseLostError);
    }
    await left(scene, 4, t.signal);
    assert.equal(a.signal.aborted, false);
  });

  test('that somebody removes aborts the signal of each user, and the next call gives a new one', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const body = { ...SLEEP, Labels: scene.labels };
    const [first, second] = [await mine.reuse(body), await mine.reuse(body)];
    await first.container.start();

    // Act
    await removeOutside(scene.docker, first.container.id);
    await using next = await mine.reuse(body);
    await next.container.start();

    // Assert
    for (const { signal } of [first, second]) {
      await aborted(signal, t.signal);
      assert.ok(signal.reason instanceof LeaseLostError);
    }
    assert.notEqual(next.container.id, first.container.id);
    assert.equal((await next.container.inspect()).State?.Status, 'running');
    assert.equal(next.signal.aborted, false);
  });

  test('gives its root no way to the socket of the engine', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await using use = await mine.reuse({ ...SLEEP, Labels: scene.labels });
    await use.container.start();

    // Act
    const found = await sh(
      use.container,
      `id -u; ls /proc | grep -c '^[0-9]'
       for process in /proc/[0-9]*; do
         [ -S "$process/root/var/run/docker.sock" ] && echo "$process"
       done; true`,
      t.signal,
    );

    // Assert
    const [user, processes, ...open] = found.trim().split('\n');
    assert.equal(user, '0');
    // Those of the keeper too.
    assert.ok(Number(processes) > 3, found);
    assert.deepEqual(open, []);
  });

  test('that never started goes with its last user', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const use = await mine.reuse({ ...SLEEP, Labels: scene.labels });
    const before = await use.container.inspect();

    // Act
    await use[Symbol.asyncDispose]();

    // Assert
    assert.equal(before.State?.Status, 'created');
    // The lease of the owner and its reaper.
    await left(scene, 2, t.signal);
  });
});

describe('reuse()', () => {
  test('rejects with NameTakenError when something else has the name of the keeper', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const body = { ...SLEEP, Labels: scene.labels };
    const use = await mine.reuse(body);
    const keeper = await findKeeper(scene.docker, use.container);
    const name = await readName(keeper);
    await use[Symbol.asyncDispose]();
    await gone(scene.docker, keeper, t.signal);
    const taker = await scene.docker.containers.create(
      {
        ...SLEEP,
        Labels: scene.labels,
        HostConfig: scene.withProcess,
      },
      { name },
    );

    // Act
    const reusing = mine.reuse(body);

    // Assert
    await assert.rejects(
      reusing,
      (error) =>
        error instanceof NameTakenError &&
        error.takenName === name &&
        error.container === taker.id,
    );
    // The taker, the lease of the owner and its reaper.
    await left(scene, 3, t.signal);
  });
});

describe('a keeper', () => {
  test(
    'keeps the container for a user that comes while it ends, and a user that comes later gets another one',
    { skip: skipOwnEngine },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-reaper-',
      );
      const directory = join(scratch.path, 'engine');
      await using own = await engineOfItsOwn(scene, { directory }, t.signal);
      // This engine has no socket at the usual path, so each keeper that an
      // owner starts through a relay gets the relay.
      const through = async (folder: string) => {
        await mkdir(join(directory, folder));
        return relayTo(own.docker.host, join(directory, folder));
      };
      await using before = await through('before');
      await using after = await through('after');
      await using beforeDocker = await before.connect();
      await using afterDocker = await after.connect();
      const images = IMAGES;
      await using user = new DockerOwner({
        docker: own.docker,
        images,
        clock: globalThis,
      });
      await using first = new DockerOwner({
        docker: beforeDocker,
        images,
        clock: globalThis,
      });
      await using second = new DockerOwner({
        docker: afterDocker,
        images,
        clock: globalThis,
      });
      const ENDED = `/rename?name=${KEEPER_NAME}ended-`;

      // Act
      // The keeper found no user, and still has its name.
      const early = await first.reuse(SLEEP);
      await early.container.start();
      const keeper = await findKeeper(own.docker, early.container);
      const name = await readName(keeper);
      before.keepBack(ENDED, 'request');
      await early[Symbol.asyncDispose]();
      await before.seen;
      const same = await user.reuse(SLEEP);
      before.pass();
      await retired(keeper, t.signal);

      // The keeper gave up its name, and does not know it yet.
      const body = { ...SLEEP, Env: ['ANOTHER=body'] };
      const late = await second.reuse(body);
      await late.container.start();
      after.keepBack(ENDED, 'answer');
      await late[Symbol.asyncDispose]();
      await after.seen;
      const another = await user.reuse(body);
      await another.container.start();
      after.pass();

      // A user whose lease ended in the middle of its call can still give a
      // name to a keeper that waits only for the users that it knows.
      await keeper.rename(name);
      const found = await user.reuse(SLEEP);
      await same[Symbol.asyncDispose]();
      await retired(keeper, t.signal);

      // Assert
      assert.equal(same.container.id, early.container.id);
      assert.equal(same.signal.aborted, false);
      assert.equal(found.container.id, early.container.id);
      assert.notEqual(another.container.id, late.container.id);
      for (const use of [found, another]) {
        assert.equal((await use.container.inspect()).State?.Status, 'running');
        assert.equal(use.signal.aborted, false);
        await use[Symbol.asyncDispose]();
      }
      // The leases of the three owners and their reapers. The keeper of `late`
      // found the lease of `another`, and ended with it.
      await left(own, 6, t.signal);
    },
  );

  test(
    'ends with its container when a restart of the engine cut every user and kept both',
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
      await using mine = new DockerOwner({
        docker: own.docker,
        images: IMAGES,
        clock: globalThis,
      });
      const use = await mine.reuse(SLEEP);
      await use.container.start();
      const keeper = await findKeeper(own.docker, use.container);

      // Act
      await own.kill();
      await own.boot();

      // Assert
      await aborted(use.signal, t.signal);
      await gone(own.docker, keeper, t.signal);
      await gone(own.docker, use.container, t.signal);
    },
  );
});

test('a reaper removes a keeper and a shared container that nobody is left to start, and no other one', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  await using mine = new DockerOwner({
    ...scene,
    images: IMAGES,
    clock: globalThis,
  });
  const use = await mine.reuse({ ...SLEEP, Labels: scene.labels });
  const keeper = await findKeeper(scene.docker, use.container);
  const starter = (await scene.containers()).find(
    ({ Id, Labels }) =>
      Id !== keeper.id && Labels?.[REQUEST_LABEL] !== undefined,
  );
  const orphans = [
    await container(scene, { [KEEPER_LABEL]: endedOwner() }),
    await container(scene, { [SHARED_LABEL]: endedOwner() }),
  ];
  const waiting = await container(scene, {
    [KEEPER_LABEL]: starter?.Id ?? '',
  });

  // Act
  // More than one, because the engine also has the orphans of other tests.
  while (
    (await Promise.all(orphans.map(({ stays }) => stays()))).includes(true)
  )
    await reap(scene, t.signal);

  // Assert
  assert.equal(await waiting.stays(), true);
  assert.equal((await use.container.inspect()).State?.Status, 'created');
  assert.equal(use.signal.aborted, false);
});
