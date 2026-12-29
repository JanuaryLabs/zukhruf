import assert from 'node:assert/strict';
import { describe } from 'node:test';

import type { Container } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { DockerOwner } from './index.ts';
import { engine } from './testing/engine.ts';
import { IMAGES } from './testing/images.ts';
import { STAY, owner } from './testing/owner-process.ts';
import { sh, sharedServer } from './testing/shared-server.ts';
import { left } from './testing/waits.ts';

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
});

describe('the disposal of an undo step', () => {
  test('rejects with the output of a command that fails and keeps the step, which another disposal then runs', async (t) => {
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
    await step[Symbol.asyncDispose]();
    await mine[Symbol.asyncDispose]();
    await left(scene, 1, t.signal);
    assert.deepEqual(await ran(server, t.signal), ['undone']);
    assert.deepEqual(await scene.objects(), []);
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

test('a command arrives byte for byte through the reaper', async (t) => {
  // Arrange
  await using scene = await engine(t.signal);
  const server = await sharedServer(scene);
  const mine = new DockerOwner({
    ...scene,
    images: IMAGES,
    clock: globalThis,
  });
  for (const [index, command] of Object.values(COMMANDS).entries())
    await mine.undoIn(server, [
      'sh',
      '-c',
      WRITE_ARGUMENTS,
      `/arguments-${index}`,
      ...command,
    ]);

  // Act
  await mine[Symbol.asyncDispose]();

  // Assert
  await left(scene, 1, t.signal);
  assert.deepEqual(await scene.objects(), []);
  for (const [index, [what, command]] of Object.entries(COMMANDS).entries()) {
    const output = await sh(server, `cat /arguments-${index}`, t.signal);
    assert.deepEqual(
      lines(output).map((line) =>
        new TextDecoder().decode(Uint8Array.fromHex(line)),
      ),
      command,
      what,
    );
  }
});
