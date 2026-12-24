import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { test } from '@zukhruf/parameterized-test';

import { DockerOwner } from './index.ts';
import { STEP_FOLDER_LABEL } from './labels.ts';
import { engineOfItsOwn, skipOwnEngine } from './testing/engine-of-its-own.ts';
import { engine } from './testing/engine.ts';
import { IMAGE, IMAGES } from './testing/images.ts';
import { killedOwner, reap } from './testing/orphans.ts';
import { STAY, owner } from './testing/owner-process.ts';
import { findReaper, readTurns } from './testing/reapers.ts';
import { relayTo } from './testing/relay.ts';
import { sh } from './testing/shared-server.ts';
import { left } from './testing/waits.ts';

/**
 * An engine whose host is the inside of a container, because the subject
 * deletes folders of the host. No test here may use the engine of the machine.
 */
async function throwawayEngine(signal: AbortSignal) {
  await using stack = new AsyncDisposableStack();
  const scene = stack.use(await engine(signal));
  const own = stack.use(await engineOfItsOwn(scene, {}, signal));
  const disposal = stack.move();
  return {
    docker: own.docker,
    labels: {},
    containers: own.containers,
    /** The volumes, and so the steps, that the engine has. */
    steps: async () =>
      (await own.docker.volumes.list()).map(({ Name }) => Name),
    /** Runs a script on the host of the engine. Its arguments are `$1` and so on. */
    host: async (script: string, ...paths: string[]) => {
      const set = paths.map((path) => `'${path.replaceAll("'", `'\\''`)}'`);
      return sh(own.host, `set -- ${set.join(' ')}\n${script}`, signal);
    },
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}

const WAYS = [
  [
    'the reaper',
    async (_step: AsyncDisposable, mine: DockerOwner) =>
      mine[Symbol.asyncDispose](),
  ],
  [
    'the disposal',
    async (step: AsyncDisposable, mine: DockerOwner) => {
      await step[Symbol.asyncDispose]();
      await mine[Symbol.asyncDispose]();
    },
  ],
] as const;

describe('a folder of the host', { skip: skipOwnEngine }, () => {
  test('goes after a SIGKILL of its process, and what its links name and its sibling stay', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    await using child = await owner(
      `await owner.folder('/srv/test/mine'); console.log('recorded'); ${STAY}`,
      at,
      t.signal,
      { DOCKER_HOST: at.docker.host },
    );
    await child.lines()[Symbol.asyncIterator]().next();
    assert.equal((await at.steps()).length, 1);
    await at.host(`
      mkdir -p /srv/test/mine/deep/er /srv/test/sibling /srv/kept
      echo kept > /srv/kept/file
      chmod 640 /srv/kept/file
      ln /srv/kept/file /srv/test/mine/hard
      ln -s / /srv/test/mine/root
      ln -s /srv/kept /srv/test/mine/link
      touch '/srv/test/mine/a name' /srv/test/mine/deep/er/file
      chmod 000 /srv/test/mine/deep/er/file /srv/test/mine/deep/er /srv/test/mine/deep`);
    const root = await at.host('ls -A /');

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    await left(at, 0, t.signal);
    assert.equal(await at.host('ls -A /srv/test'), 'sibling\n');
    assert.equal(await at.host('ls -A /'), root);
    assert.equal(
      await at.host('stat -c %a /srv/kept/file; cat /srv/kept/file'),
      '640\nkept\n',
    );
    assert.deepEqual(await at.steps(), []);
  });

  test('goes only after a container of its process that still writes to it, for which a volume does not wait', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    const mine = new DockerOwner({ ...at, images: IMAGES, clock: globalThis });
    await mine.folder('/srv/test/mine');
    const [step] = await at.steps();
    const Labels = await mine.labels();
    await at.docker.volumes.create({ Labels });
    await at.host('mkdir -p /srv/test');
    // It would make the folder again.
    const { container: writer } = await mine.container(
      {
        Image: IMAGE,
        Cmd: [
          'sh',
          '-c',
          'while :; do mkdir -p /test/mine; echo >> /test/mine/file; done',
        ],
        HostConfig: { Binds: ['/srv/test:/test'] },
      },
      { firstProcess: true },
    );
    await writer.start();
    const shim = `$(pgrep -f '[c]ontainerd-shim.* -id ${writer.id}')`;
    // The engine cannot end a container whose shim does not answer.
    await at.host(`kill -STOP ${shim}`);
    const reaper = await findReaper(at.docker, Labels);

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    const turns = readTurns(reaper, t.signal);
    for (const pause of [1, 2])
      assert.equal(
        (await turns.next()).value,
        `folder/${String(step)} left, again in ${pause} s`,
      );
    const size = async () =>
      Number(await at.host('stat -c %s /srv/test/mine/file'));
    const before = await size();
    while ((await size()) === before) t.signal.throwIfAborted();
    assert.deepEqual(await at.steps(), [step]);
    await at.host(`kill -CONT ${shim}`);
    await left(at, 0, t.signal);
    assert.equal(await at.host('ls -A /srv/test'), '');
    assert.deepEqual(await at.steps(), []);
  });

  void test.each(WAYS, ([way, undo]) =>
    test(`goes through ${way} by its exact name`, async (t) => {
      // Arrange
      await using at = await throwawayEngine(t.signal);
      const mine = new DockerOwner({
        ...at,
        images: IMAGES,
        clock: globalThis,
      });
      const paths = [
        '/srv/a "quoted", \'parent\'\n/a "quoted"\n\'name\', ',
        '/srv/ {{.Name}} $(touch /evil)/-rf',
        '/top',
        '/srv/C:\\parent\\/C:\\a\\b',
      ];
      const steps = await Promise.all(paths.map((path) => mine.folder(path)));
      await at.host(
        'for path; do mkdir -p -- "$path/sub" "$path-sibling"; done',
        ...paths,
      );

      // Act
      await Promise.all(steps.map((step) => undo(step, mine)));

      // Assert
      await left(at, 0, t.signal);
      const exists = async (...names: string[]) =>
        at.host(
          'for path; do [ -e "$path" ] && echo yes || echo no; done',
          ...names,
        );
      assert.equal(await exists(...paths, '/evil'), 'no\n'.repeat(5));
      assert.equal(
        await exists(...paths.map((path) => `${path}-sibling`)),
        'yes\n'.repeat(4),
      );
      assert.deepEqual(await at.steps(), []);
    }),
  );

  void test.each(WAYS, ([way, undo]) =>
    test(`goes through ${way} with no content of what is mounted in it or of what it links to`, async (t) => {
      // Arrange
      await using at = await throwawayEngine(t.signal);
      const mine = new DockerOwner({
        ...at,
        images: IMAGES,
        clock: globalThis,
      });
      const mounted = await mine.folder('/srv/test/mounted');
      const linked = await mine.folder('/srv/test/linked');
      await at.host(`
        mkdir -p /srv/kept /srv/test/mounted/disk
        touch /srv/kept/file
        chmod 000 /srv/kept
        mount --bind /srv/kept /srv/test/mounted/disk
        ln -s ../kept /srv/test/linked`);

      // Act
      await linked[Symbol.asyncDispose]();
      await undo(mounted, mine);

      // Assert
      await left(at, 0, t.signal);
      assert.equal(
        await at.host('ls -A /srv/test; stat -c %a /srv/kept; ls -A /srv/kept'),
        '0\nfile\n',
      );
      assert.deepEqual(await at.steps(), []);
    }),
  );

  void test.each(WAYS, ([way, undo]) =>
    test(`that is missing, or whose parent is, is done for ${way}, which makes nothing`, async (t) => {
      // Arrange
      await using at = await throwawayEngine(t.signal);
      const mine = new DockerOwner({
        ...at,
        images: IMAGES,
        clock: globalThis,
      });
      const steps = [
        await mine.folder('/srv/mine'),
        await mine.folder('/srv/no\nparent/mine'),
      ];

      // Act
      await Promise.all(steps.map((step) => undo(step, mine)));

      // Assert
      await left(at, 0, t.signal);
      assert.deepEqual(await at.steps(), []);
      assert.equal(await at.host('ls -A /srv'), '');
    }),
  );

  test('of a killed process whose reaper is gone too goes when another owner ends', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    await killedOwner(
      at.docker,
      `await owner.folder('/srv/mine');`,
      t.signal,
      (reaper) => reaper.remove({ force: true }),
    );
    await at.host('mkdir -p /srv/mine/sub');

    // Act
    await reap(at, t.signal);

    // Assert
    await left(at, 0, t.signal);
    assert.equal(await at.host('ls -A /srv'), '');
    assert.deepEqual(await at.steps(), []);
  });

  test('goes when its process was killed during the disposal of its step', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    // The reaper finds this socket first, so it does not use the relay.
    await at.host(
      'ln -s "$1" /var/run/docker.sock',
      new URL(at.docker.host).pathname,
    );
    await using relay = await relayTo(at.docker.host);
    await using child = await owner(
      `const step = await owner.folder('/srv/mine');
       console.log('recorded');
       await new Promise((resolve) => process.stdin.once('data', resolve));
       await step[Symbol.asyncDispose]();`,
      at,
      t.signal,
      { DOCKER_HOST: relay.host },
    );
    assert.equal(
      (await child.lines()[Symbol.asyncIterator]().next()).value,
      'recorded',
    );
    await at.host('mkdir -p /srv/mine/sub');
    // So the container that removes the folder is created and never starts.
    relay.keepBack('/attach', 'request');
    child.stdin.write('\n');
    await relay.seen;
    // The lease of the owner, its reaper, and that container.
    assert.equal((await at.containers()).length, 3);

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    await left(at, 0, t.signal);
    assert.equal(await at.host('ls -A /srv'), '');
    assert.deepEqual(await at.steps(), []);
  });
});

describe('folder()', { skip: skipOwnEngine }, () => {
  test('rejects a path that names no folder, or that a reaper cannot give to the engine, and records nothing', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    await using mine = new DockerOwner({
      ...at,
      images: IMAGES,
      clock: globalThis,
    });
    const paths = [
      '/',
      '/srv/..',
      'srv/mine',
      '/srv/a\0b',
      '/srv/a\r\nb/mine',
      'C:\\',
      'C:/',
      'C:\\Users\\..',
      'C:mine',
      'C:\\a\0b',
    ];

    // Act
    const steps = await Promise.allSettled(
      paths.map((path) => mine.folder(path)),
    );

    // Assert
    assert.deepEqual(
      steps.map((step, index) => [
        paths[index],
        step.status === 'rejected' && step.reason instanceof RangeError,
      ]),
      paths.map((path) => [path, true]),
    );
    assert.deepEqual(await at.steps(), []);
  });

  test('rejects a UNC path, says so, and records nothing', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    await using mine = new DockerOwner({
      ...at,
      images: IMAGES,
      clock: globalThis,
    });

    // Act
    const step = async () => {
      await mine.folder('\\\\server\\share\\mine');
    };

    // Assert
    await assert.rejects(step, { name: 'RangeError', message: /UNC path/ });
    assert.deepEqual(await at.steps(), []);
  });

  void test.each(
    [
      ['C:\\Users\\me\\Temp\\x', 'C:\\Users\\me\\Temp\\x'],
      ['c:/Users//me/../you\\x/', 'c:\\Users\\you\\x'],
      ['C:/x', 'C:\\x'],
    ] as const,
    ([path, resolved]) =>
      test(`records the path ${path} of a Windows host as ${resolved}`, async (t) => {
        // Arrange
        await using at = await throwawayEngine(t.signal);
        await using mine = new DockerOwner({
          ...at,
          images: IMAGES,
          clock: globalThis,
        });

        // Act
        const step = await mine.folder(path);

        // Assert
        const [recorded] = await at.docker.volumes.list();
        // A Linux engine cannot mount the parent, so the step must not run.
        await step.keep();
        assert.equal(recorded?.Labels?.[STEP_FOLDER_LABEL], resolved);
      }),
  );

  test('records the path that it resolved', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    const mine = new DockerOwner({ ...at, images: IMAGES, clock: globalThis });
    await at.host('mkdir -p /srv/mine /srv/other');

    // Act
    await mine.folder('/srv//other/.././mine/');

    // Assert
    const [step] = await at.docker.volumes.list();
    assert.ok(Object.values(step?.Labels ?? {}).includes('/srv/mine'));
    await mine[Symbol.asyncDispose]();
    await left(at, 0, t.signal);
    assert.equal(await at.host('ls -A /srv'), 'other\n');
  });
});

describe('the step of a folder', { skip: skipOwnEngine }, () => {
  test('stays through a prune of the volumes', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    await using mine = new DockerOwner({
      ...at,
      images: IMAGES,
      clock: globalThis,
    });
    await mine.folder('/srv/mine');
    const steps = await at.steps();
    // One that the prune removes.
    await at.docker.volumes.create({});

    // Act
    await at.host(
      'docker --host "unix://$1" volume prune --force',
      new URL(at.docker.host).pathname,
    );

    // Assert
    assert.equal(steps.length, 1);
    assert.deepEqual(await at.steps(), steps);
  });

  test('keeps the folder after keep()', async (t) => {
    // Arrange
    await using at = await throwawayEngine(t.signal);
    const mine = new DockerOwner({ ...at, images: IMAGES, clock: globalThis });
    const step = await mine.folder('/srv/mine');
    await at.host('mkdir -p /srv/mine');

    // Act
    await step.keep();

    // Assert
    assert.deepEqual(await at.steps(), []);
    await step[Symbol.asyncDispose]();
    await mine[Symbol.asyncDispose]();
    await left(at, 0, t.signal);
    assert.equal(await at.host('ls -A /srv'), 'mine\n');
  });

  void test.each(WAYS, ([way, undo]) =>
    test(`stays when its disposal cannot remove the folder and rejects, and ${way} then removes both`, async (t) => {
      // Arrange
      await using at = await throwawayEngine(t.signal);
      const mine = new DockerOwner({
        ...at,
        images: IMAGES,
        clock: globalThis,
      });
      const step = await mine.folder('/srv/mine');
      await at.host(`
        mount -t tmpfs none /srv
        mkdir /srv/mine
        mount -o remount,ro none /srv`);

      // Act
      const disposal = async () => {
        await step[Symbol.asyncDispose]();
      };

      // Assert
      await assert.rejects(
        disposal,
        /\/srv\/mine was not removed.*Read-only file system/s,
      );
      assert.equal((await at.steps()).length, 1);
      await at.host('mount -o remount,rw none /srv');
      await undo(step, mine);
      await left(at, 0, t.signal);
      assert.equal(await at.host('ls -A /srv'), '');
      assert.deepEqual(await at.steps(), []);
    }),
  );
});
