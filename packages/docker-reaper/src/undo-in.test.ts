import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe } from 'node:test';

import type { Container } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner } from './index.ts';
import { engineOfItsOwn, skipOwnEngine } from './testing/engine-of-its-own.ts';
import { engine, skip } from './testing/engine.ts';
import { IMAGES } from './testing/images.ts';
import { killedOwner, reap } from './testing/orphans.ts';
import { STAY, owner } from './testing/owner-process.ts';
import { findReaper, readTurns } from './testing/reapers.ts';
import { relayTo } from './testing/relay.ts';
import { sh, sharedServer } from './testing/shared-server.ts';
import { left, objectsLeft } from './testing/waits.ts';

const POSTGRES = 'postgres:18-alpine';

/** Adds `line` to a file of the container that tells which commands ran. */
const run = (line: number | string) => ['sh', '-c', `echo ${line} >> /ran`];

/** As `run()`, but fails with an output until the container has the file /fixed. */
const runOnceFixed = (line: number | string) => [
  'sh',
  '-c',
  `[ -f /fixed ] || { echo not fixed; exit 3; }; echo ${line} >> /ran`,
];

/** The lines of an output that ends with a line break. */
const lines = (output: string) => output.split('\n').slice(0, -1);

/** The lines of the commands that ran. */
const ran = async (container: Container, signal: AbortSignal) =>
  lines(await sh(container, 'touch /ran; cat /ran', signal));

const COMMANDS = {
  'several lines and quotes': [
    'sh',
    '-c',
    `echo "a 'b' <> $HOME"\nIF EXISTS (SELECT 1 FROM sys.x WHERE n = N'o''k' AND m <> 'z')\nBEGIN\n  DROP LOGIN [a]\nEND`,
  ],
  'line breaks at the end': ['x', 'last\n\n'],
  'empty and blank': ['x', '', ' ', '\t'],
  'signs of the shell': [
    'x',
    '$(touch /tmp/evil) `id` ; & | * ? \\ \\\\ ! # ~ %s {{.Name}}',
  ],
  'not ASCII': ['x', 'é ü 漢字 😀'],
  'a dash at the start': ['x', '-n', '--', '-e'],
  'the longest argument': ['x', 'y'.repeat(128 * 1024 - 1)],
};

/** Writes the bytes of each argument after the first one to the file that the first one names. */
const WRITE_ARGUMENTS =
  'for a; do printf "%s" "$a" | od -An -v -tx1 | tr -d " \\n"; echo; done > "$0"';

describe('the reaper', () => {
  test('drops a table that a killed process created in a Postgres that others use, and leaves the one of another owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    if ((await scene.docker.images.inspect(POSTGRES)) === undefined)
      await scene.docker.images.pull(POSTGRES, { signal: t.signal });
    const server = await sharedServer(scene, {
      Image: POSTGRES,
      Env: ['POSTGRES_HOST_AUTH_METHOD=trust'],
    });
    // The server that only prepares the data folder does not listen on TCP.
    await sh(
      server,
      'until pg_isready --host 127.0.0.1; do sleep 0.1; done',
      t.signal,
    );
    const psql = (query: string) => [
      'psql',
      '--username=postgres',
      '--no-align',
      '--tuples-only',
      `--command=${query}`,
    ];
    const tables = async () => {
      const { output } = await server.exec({
        Cmd: psql(
          `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`,
        ),
      });
      return lines(output);
    };
    await using other = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await using _step = await other.undoIn(
      server,
      psql('DROP TABLE IF EXISTS of_another'),
    );
    await server.exec({ Cmd: psql('CREATE TABLE of_another ()') });
    await using child = await owner(
      `const server = await docker.containers.find(${JSON.stringify(server.id)});
       await owner.undoIn(server, ${JSON.stringify(psql('DROP TABLE IF EXISTS of_the_killed'))});
       await server.exec({ Cmd: ${JSON.stringify(psql('CREATE TABLE of_the_killed ()'))} });
       console.log('created'); ${STAY}`,
      scene,
      t.signal,
    );
    await child.lines()[Symbol.asyncIterator]().next();
    assert.deepEqual(await tables(), ['of_another', 'of_the_killed']);

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    // The server, and the lease of the other owner with its reaper.
    await left(scene, 3, t.signal);
    assert.deepEqual(await tables(), ['of_another']);
    // The step of the other owner.
    assert.equal((await scene.objects()).length, 1);
  });

  test('runs the command of a process that was killed before its change', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const server = await sharedServer(scene);
    await using child = await owner(
      `const server = await docker.containers.find(${JSON.stringify(server.id)});
       await owner.undoIn(server, ${JSON.stringify(['sh', '-c', 'rm -f /change && echo undone >> /ran'])});
       console.log('recorded'); ${STAY}`,
      scene,
      t.signal,
    );
    await child.lines()[Symbol.asyncIterator]().next();
    assert.equal((await scene.objects()).length, 1);

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    await left(scene, 1, t.signal);
    assert.deepEqual(await ran(server, t.signal), ['undone']);
    assert.deepEqual(await scene.objects(), []);
  });

  test('runs the last step of a container first, and none before one that fails', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const server = await sharedServer(scene);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    // More than ten, because 10 comes before 9 in the order of a text.
    for (const number of Array(12).keys())
      await mine.undoIn(
        server,
        number === 9 ? runOnceFixed(number) : run(number),
      );
    const reaper = await findReaper(scene.docker, await mine.labels());

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    const turns = readTurns(reaper, t.signal);
    // After the second try too, no step before the one that fails ran.
    for (const pause of [1, 2])
      assert.equal(
        (await turns.next()).value,
        `step/${server.id} left, again in ${pause} s`,
      );
    assert.deepEqual(await ran(server, t.signal), ['11', '10']);
    assert.equal((await scene.objects()).length, 10);
    await sh(server, 'touch /fixed', t.signal);
    await left(scene, 1, t.signal);
    assert.deepEqual(
      await ran(server, t.signal),
      [...Array(12).keys()].toReversed().map(String),
    );
    assert.deepEqual(await scene.objects(), []);
  });

  test('runs the step of one container and removes a volume while a command hangs in another container', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const servers = [await sharedServer(scene), await sharedServer(scene)];
    // In the order of the ids, the one that hangs is the first.
    const [hangs, server] = servers.toSorted((one, other) =>
      one.id < other.id ? -1 : 1,
    );
    assert.ok(hangs);
    assert.ok(server);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const Labels = await mine.labels();
    await mine.undoIn(hangs, ['sleep', '600']);
    const [silent] = await scene.objects();
    await mine.undoIn(server, run('undone'));
    await scene.docker.volumes.create({ Labels });
    const reaper = await findReaper(scene.docker, Labels);

    // Act
    await mine[Symbol.asyncDispose]();

    // Assert
    await objectsLeft(scene, [String(silent)], t.signal);
    assert.deepEqual(await ran(server, t.signal), ['undone']);
    assert.equal((await reaper.inspect()).State?.Running, true);
    // The end of a container is the end of its steps.
    await hangs.remove({ force: true });
    await left(scene, 1, t.signal);
    assert.deepEqual(await scene.objects(), []);
  });

  test('names a step that is left and the output of its command in its last report', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const server = await sharedServer(scene);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    await mine.undoIn(server, runOnceFixed('undone'));
    const [step] = await scene.objects();
    const reaper = await findReaper(scene.docker, await mine.labels());
    await mine[Symbol.asyncDispose]();
    await readTurns(reaper, t.signal).next();

    // Act
    // Its timer sends this signal to it after 10 minutes.
    await reaper.kill('SIGALRM');

    // Assert
    await reaper.wait({ signal: t.signal });
    const { output } = await reaper.logs();
    assert.ok(
      output.includes(
        `step/${server.id}: undo step ${String(step)}:\nnot fixed\n`,
      ),
      output,
    );
    assert.deepEqual(await scene.objects(), [step]);
    // The end of the container is the end of the step, which a new reaper removes.
    await server.remove({ force: true });
    while ((await scene.containers()).length > 0) await reap(scene, t.signal);
    await objectsLeft(scene, [], t.signal);
  });

  void test.each(
    [
      ['is gone too', (reaper: Container) => reaper.remove({ force: true })],
      ['is stopped', (reaper: Container) => reaper.kill()],
    ] as const,
    ([state, end]) =>
      test(
        `that another one starts for a killed process whose reaper ${state} runs each step, and tries again what failed`,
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
          const at = { docker: own.docker, labels: {} };
          const fails = await sharedServer(at);
          const server = await sharedServer(at);
          const Labels = await killedOwner(
            own.docker,
            `for (const [id, command] of ${JSON.stringify([
              [fails.id, runOnceFixed('fixed')],
              [server.id, run('first')],
              [server.id, run('last')],
            ])})
               await owner.undoIn(await docker.containers.find(id), command);`,
            t.signal,
            end,
          );

          // Act
          await reap(at, t.signal);

          // Assert
          const reaper = await findReaper(own.docker, Labels);
          assert.equal(
            (await readTurns(reaper, t.signal).next()).value,
            `step/${fails.id} left, again in 1 s`,
          );
          while ((await own.docker.volumes.list()).length > 1)
            t.signal.throwIfAborted();
          assert.deepEqual(await ran(server, t.signal), ['last', 'first']);
          await sh(fails, 'touch /fixed', t.signal);
          await left(own, 2, t.signal);
          assert.deepEqual(await ran(fails, t.signal), ['fixed']);
          assert.deepEqual(await ran(server, t.signal), ['last', 'first']);
          assert.deepEqual(await own.docker.volumes.list(), []);
        },
      ),
  );

  test(
    'of a killed process starts a command that hangs once, while five other owners end',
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
      const at = { docker: own.docker, labels: {} };
      const server = await sharedServer(at);
      const Labels = await killedOwner(
        own.docker,
        `await owner.undoIn(await docker.containers.find(${JSON.stringify(server.id)}), ['sleep', '601']);`,
        t.signal,
      );
      const running = async () =>
        Number(await sh(server, `pgrep -fx 'sleep 601' | wc -l`, t.signal));

      // Act
      for (const _ of Array(5)) await reap(at, t.signal);

      // Assert
      while ((await running()) === 0) t.signal.throwIfAborted();
      assert.equal(await running(), 1);
      // The server, and the one reaper of the killed process.
      await left(own, 2, t.signal);
      await findReaper(own.docker, Labels);
    },
  );
});

describe('undoIn()', () => {
  void test.each(
    [
      ['of 128 KiB', 'y'.repeat(128 * 1024)],
      ['of 128 KiB in fewer signs', 'é'.repeat(64 * 1024)],
    ] as const,
    ([size, argument]) =>
      test(`rejects an argument ${size} and records nothing, because no reaper could run it`, async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        const server = await sharedServer(scene);
        await using mine = new DockerOwner({
          ...scene,
          images: IMAGES,
          clock: globalThis,
        });

        // Act
        const step = mine.undoIn(server, ['true', argument]);

        // Assert
        await assert.rejects(step, RangeError);
        assert.deepEqual(await scene.objects(), []);
      }),
  );

  test(
    'leaves no step when its caller aborts during the record',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      const server = await sharedServer(scene);
      await using relay = await relayTo(scene.docker.host);
      await using docker = await relay.connect();
      await using mine = new DockerOwner({
        ...scene,
        docker,
        images: IMAGES,
        clock: globalThis,
      });
      await mine.labels();
      relay.keepBack('/volumes/create');
      const abort = new AbortController();
      const reason = new Error('no longer');

      // Act
      const step = mine.undoIn(server, run('undone'), { signal: abort.signal });
      await relay.seen;
      abort.abort(reason);

      // Assert
      await assert.rejects(step, (error) => error === reason);
      assert.equal((await scene.objects()).length, 1);
      relay.pass();
      await objectsLeft(scene, [], t.signal);
      await mine[Symbol.asyncDispose]();
      await left(scene, 1, t.signal);
      assert.deepEqual(await ran(server, t.signal), []);
    },
  );
});

describe('the disposal of an undo step', () => {
  test('runs the command once and removes the step', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const server = await sharedServer(scene);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const step = await mine.undoIn(server, run('undone'));
    assert.equal((await scene.objects()).length, 1);

    // Act
    await step[Symbol.asyncDispose]();
    const after = await scene.objects();
    await step[Symbol.asyncDispose]();
    await step.keep();

    // Assert
    assert.deepEqual(after, []);
    await mine[Symbol.asyncDispose]();
    await left(scene, 1, t.signal);
    assert.deepEqual(await ran(server, t.signal), ['undone']);
  });

  void test.each(
    [
      [
        'another disposal',
        (step: AsyncDisposable) => step[Symbol.asyncDispose](),
      ],
      ['the reaper', async () => {}],
    ] as const,
    ([next, again]) =>
      test(`rejects with the output of a command that fails and keeps the step, which ${next} then runs`, async (t) => {
        // Arrange
        await using scene = await engine(t.signal);
        const server = await sharedServer(scene);
        const mine = new DockerOwner({
          ...scene,
          images: IMAGES,
          clock: globalThis,
        });
        const step = await mine.undoIn(server, runOnceFixed('undone'));

        // Act
        const disposal = async () => {
          await step[Symbol.asyncDispose]();
        };

        // Assert
        await assert.rejects(disposal, (error) => {
          assert.ok(Error.isError(error));
          assert.match(error.message, /exit code 3 .*\/fixed.*\nnot fixed\n$/s);
          return true;
        });
        assert.equal((await scene.objects()).length, 1);
        await sh(server, 'touch /fixed', t.signal);
        await again(step);
        await mine[Symbol.asyncDispose]();
        await left(scene, 1, t.signal);
        assert.deepEqual(await ran(server, t.signal), ['undone']);
        assert.deepEqual(await scene.objects(), []);
      }),
  );

  test('rejects and keeps the step while the container is paused', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const server = await sharedServer(scene);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const step = await mine.undoIn(server, run('undone'));
    await server.pause();

    // Act
    const disposal = async () => {
      await step[Symbol.asyncDispose]();
    };

    // Assert
    await assert.rejects(disposal, /so the step stays: 'sh' '-c' 'echo undone/);
    assert.equal((await scene.objects()).length, 1);
    await server.unpause();
    await mine[Symbol.asyncDispose]();
    await left(scene, 1, t.signal);
    assert.deepEqual(await ran(server, t.signal), ['undone']);
    assert.deepEqual(await scene.objects(), []);
  });

  test('does nothing after keep(), which keeps the change', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const server = await sharedServer(scene);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const step = await mine.undoIn(server, run('undone'));

    // Act
    await step.keep();
    const after = await scene.objects();
    await step[Symbol.asyncDispose]();

    // Assert
    assert.deepEqual(after, []);
    await mine[Symbol.asyncDispose]();
    await left(scene, 1, t.signal);
    assert.deepEqual(await ran(server, t.signal), []);
  });

  test('removes the step of a container that is gone', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const server = await sharedServer(scene);
    const mine = new DockerOwner({
      ...scene,
      images: IMAGES,
      clock: globalThis,
    });
    const step = await mine.undoIn(server, run('undone'));
    await server.remove({ force: true });

    // Act
    await step[Symbol.asyncDispose]();

    // Assert
    assert.deepEqual(await scene.objects(), []);
    await mine[Symbol.asyncDispose]();
    await left(scene, 0, t.signal);
  });
});

void test.each(
  [
    ['the reaper', async () => {}],
    [
      'the disposal',
      async (steps: readonly AsyncDisposable[]) => {
        for (const step of steps) await step[Symbol.asyncDispose]();
      },
    ],
  ] as const,
  ([way, undo]) =>
    test(`a command arrives byte for byte through ${way}`, async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      const server = await sharedServer(scene);
      const mine = new DockerOwner({
        ...scene,
        images: IMAGES,
        clock: globalThis,
      });
      const steps = [];
      for (const [index, command] of Object.values(COMMANDS).entries())
        steps.push(
          await mine.undoIn(server, [
            'sh',
            '-c',
            WRITE_ARGUMENTS,
            `/arguments-${index}`,
            ...command,
          ]),
        );

      // Act
      await undo(steps);
      await mine[Symbol.asyncDispose]();

      // Assert
      await left(scene, 1, t.signal);
      assert.deepEqual(await scene.objects(), []);
      for (const [index, [what, command]] of Object.entries(
        COMMANDS,
      ).entries()) {
        const output = await sh(server, `cat /arguments-${index}`, t.signal);
        assert.deepEqual(
          lines(output).map((line) =>
            new TextDecoder().decode(Uint8Array.fromHex(line)),
          ),
          command,
          what,
        );
      }
    }),
);
