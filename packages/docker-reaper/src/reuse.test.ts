import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { untilAborted } from '@zukhruf/async';
import type { Container } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner, LeaseLostError, NameTakenError } from './index.ts';
import { engineOfItsOwn, skipOwnEngine } from './testing/engine-of-its-own.ts';
import { engine, skip } from './testing/engine.ts';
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
import { findReaper, readTurns } from './testing/reapers.ts';
import { relayTo } from './testing/relay.ts';
import { sh } from './testing/shared-server.ts';
import { aborted, left } from './testing/waits.ts';

/** The id of the container that a process with this body shares, once it started it. */
const SHARE = `
  const use = await owner.reuse(body);
  await use.container.start();
  console.log(use.container.id);`;

/** In the request that creates a shared container. */
const SHARED_CREATE = '/containers/create?name=zukhruf-docker-reaper-shared-';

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

  void test.each(
    [
      ['is killed', STAY, 'SIGKILL'],
      ['disposes its use', `await use[Symbol.asyncDispose](); ${STAY}`],
      ['disposes its owner', `await owner[Symbol.asyncDispose](); ${STAY}`],
      ['has nothing more to do', ''],
    ] as const,
    ([how, then, signal]) =>
      test(`ends when its only user ${how}`, async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        await using child = await owner(
          `const body = ${JSON.stringify({ ...SLEEP, Labels: scene.labels })}; ${SHARE} ${then}`,
          scene,
          t.signal,
        );
        const { value } = await child.lines()[Symbol.asyncIterator]().next();

        // Act
        if (signal) child.signal(signal);
        if (signal || then === '') await child.ended;

        // Assert
        assert.match(String(value), /^[0-9a-f]{64}$/);
        while (
          (await scene.docker.containers.find(String(value))) !== undefined
        )
          t.signal.throwIfAborted();
      }),
  );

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

  test('that did not start yet aborts the signal of its user when it lost its keeper', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const use = await mine.reuse({ ...SLEEP, Labels: scene.labels });

    // Act
    await (await findKeeper(scene.docker, use.container)).kill();

    // Assert
    await aborted(use.signal, t.signal);
    assert.ok(use.signal.reason instanceof LeaseLostError);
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

  test('has no zombie of 200 processes that lost their parent in it', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await using use = await mine.reuse({ ...SLEEP, Labels: scene.labels });
    await use.container.start();
    // A zombie keeps its name.
    const count = 'cat /proc/[0-9]*/comm 2> /dev/null | grep -c "^sleep$"';

    // Act
    // One exec, so that no slow answer comes between the start and the count.
    const most = Number(
      await sh(
        use.container,
        `for i in $(seq 200); do (sleep 5 &); done; ${count}`,
        t.signal,
      ),
    );

    // Assert
    // The program of the container is a sleep too.
    assert.ok(most > 100, `${most} processes`);
    while (Number(await sh(use.container, count, t.signal)) > 1)
      t.signal.throwIfAborted();
  });

  test('stays when the reaper of one user and the one of another owner end, also when its image belongs to that user', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await using other = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const Labels = await mine.labels();
    const base = await scene.docker.containers.create({ ...SLEEP, Labels });
    const { ID: Image } = await base.commit();
    const body = { ...SLEEP, Image };
    await mine.reuse(body);
    const use = await other.reuse(body);
    await use.container.start();
    const reaper = await findReaper(scene.docker, Labels);

    // Act
    await mine[Symbol.asyncDispose]();
    // It has a turn only for the image, once it tried all.
    const { value: turn } = await readTurns(reaper, t.signal).next();
    await reap(scene, t.signal);

    // Assert
    assert.match(String(turn), /^image\/sha256:/);
    assert.equal((await use.container.inspect()).State?.Status, 'running');
    assert.equal(use.signal.aborted, false);
    await use[Symbol.asyncDispose]();
    await gone(scene.docker, use.container, t.signal);
    await gone(scene.docker, reaper, t.signal);
  });

  test(
    'stays in use when the connection to it was cut, and is asked for its end again after 1 s',
    { skip },
    async (t) => {
      // Arrange
      const clock = createClock();
      await using scene = await engine(t.signal);
      await using relay = await relayTo(scene.docker.host);
      await using docker = await relay.connect();
      await using mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels: scene.labels,
        clock,
      });
      await using use = await mine.reuse({ ...SLEEP, Labels: scene.labels });
      const wait = `/containers/${use.container.id}/wait?condition=removed`;
      const limit = AbortSignal.any([t.signal, use.signal]);
      await relay.sent(wait, limit);

      // Act
      relay.cut(wait);
      while (clock.countTimers() === 0) {
        limit.throwIfAborted();
        await setImmediate();
      }
      // The engine answers a wait once it knows it, and again at its end.
      relay.keepBack(wait);
      await clock.tickAsync(999);
      const pausing = clock.countTimers();
      await clock.tickAsync(1);
      await untilAborted(relay.seen, limit);
      relay.pass();
      const lostByTheCut = use.signal.aborted;
      await removeOutside(scene.docker, use.container.id);
      await aborted(use.signal, t.signal);

      // Assert
      assert.equal(pausing, 1);
      assert.equal(lostByTheCut, false);
    },
  );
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
      { ...SLEEP, Labels: scene.labels },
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

  void test.each(
    [
      {
        gone: 'keeper goes before it has its name',
        marker: `/rename?name=${KEEPER_NAME}`,
        hold: 'request',
        label: KEEPER_LABEL,
      },
      {
        gone: 'keeper goes before the create of the container',
        marker: SHARED_CREATE,
        hold: 'request',
        label: KEEPER_LABEL,
      },
      {
        gone: 'container goes after its create',
        marker: SHARED_CREATE,
        hold: 'answer',
        label: SHARED_LABEL,
      },
    ] as const,
    ({ gone: what, marker, hold, label }) =>
      test(`begins again when its ${what}`, { skip }, async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        await using relay = await relayTo(scene.docker.host);
        await using docker = await relay.connect();
        const { labels } = scene;
        await using mine = new DockerOwner({
          docker,
          images: IMAGES,
          labels,
          clock: globalThis,
        });
        relay.keepBack(marker, hold);
        const reusing = mine.reuse({ ...SLEEP, Labels: labels });
        await relay.seen;
        const victim = (await scene.containers()).find(
          ({ Labels }) => Labels?.[label] !== undefined,
        );

        // Act
        await removeOutside(scene.docker, victim?.Id);
        relay.pass();
        await using use = await reusing;
        await use.container.start();

        // Assert
        const keeper = await findKeeper(scene.docker, use.container);
        assert.ok(![use.container.id, keeper.id].includes(victim?.Id ?? ''));
        assert.equal((await use.container.inspect()).State?.Running, true);
        assert.equal(use.signal.aborted, false);
        // The two leases, the reaper, the keeper and the container.
        await left(scene, 5, t.signal);
      }),
  );

  test(
    'that its caller aborts rejects with the reason, and leaves nothing of the call',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using relay = await relayTo(scene.docker.host);
      await using docker = await relay.connect();
      const { labels } = scene;
      await using mine = new DockerOwner({
        docker,
        images: IMAGES,
        labels,
        clock: globalThis,
      });
      relay.keepBack(SHARED_CREATE);
      const stop = new AbortController();
      const reusing = mine.reuse(
        { ...SLEEP, Labels: labels },
        { signal: stop.signal },
      );
      await relay.seen;

      // Act
      const reason = new Error('enough');
      stop.abort(reason);

      // Assert
      await assert.rejects(reusing, reason);
      // The lease of the owner and its reaper.
      await left(scene, 2, t.signal);
      assert.equal(mine.signal.aborted, false);
    },
  );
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

  test('whose events broke still ends the container with its last user, and not before', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const use = await mine.reuse({ ...SLEEP, Labels: scene.labels });
    await use.container.start();
    const keeper: Container = await findKeeper(scene.docker, use.container);
    const events = () => sh(keeper, 'pidof docker || true', t.signal);
    const before = await events();

    // Act
    await sh(keeper, 'killall docker', t.signal);
    for (let now = before; now === before || now.trim() === '';)
      now = await events();
    const { State } = await use.container.inspect();
    await use[Symbol.asyncDispose]();

    // Assert
    assert.equal(State?.Status, 'running');
    assert.equal(use.signal.aborted, false);
    await left(scene, 2, t.signal);
  });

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
