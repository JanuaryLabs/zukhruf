import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';

import { createClock } from '@sinonjs/fake-timers';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Command } from './index.ts';
import {
  Processes,
  groupExists,
  groupOf,
  killGroup,
  pidIn,
  pidsIn,
  programPath,
  running,
} from './testing/processes.ts';
import { Spawns } from './testing/spawns.ts';

const index = import.meta.resolve('./index.ts');
const sleep = await programPath('sleep');
const truth = await programPath('true');

/** A Node.js process that ignores SIGTERM, writes its pid and waits forever. */
const ignoresTerm = (pids: string) =>
  `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); setInterval(() => {}, 1000);`;

test('a run given an aborted signal rejects with its reason, and spawns no process', async () => {
  // Arrange
  const reason = new Error('the caller gave up');
  const command = new Command(truth, [], {
    clock: globalThis,
    env: {},
  });
  using spawns = new Spawns();

  // Act
  const run = spawns.run(() =>
    command.run({ signal: AbortSignal.abort(reason) }),
  );

  // Assert
  await assert.rejects(run, (error) => error === reason);
  assert.deepEqual(spawns.processes, []);
});

test('a run whose signal aborts while the run looks up its file rejects with its reason, and spawns no process', async () => {
  // Arrange
  const reason = new Error('the caller gave up');
  const controller = new AbortController();
  const command = new Command(sleep, ['30'], {
    clock: globalThis,
    env: {},
  });
  using spawns = new Spawns();

  // Act: the lookup of the file awaits, so the abort lands in it.
  const run = spawns.run(() => command.run({ signal: controller.signal }));
  controller.abort(reason);

  // Assert
  await assert.rejects(run, (error) => error === reason);
  assert.deepEqual(spawns.processes, []);
});

test('a run whose signal aborts while the run spawns its process rejects with its reason, and the process is gone', async () => {
  // Arrange
  const reason = new Error('the caller gave up');
  const controller = new AbortController();
  // Act: the abort comes in the spawn, after the run found its file.
  using spawns = new Spawns(() => controller.abort(reason));
  const run = spawns.run(() =>
    new Command(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      clock: createClock(),
      env: {},
    }).run({ signal: controller.signal }),
  );

  // Assert
  await assert.rejects(run, (error) => error === reason);
  assert.deepEqual(spawns.pids.map(groupExists), [false]);
});

test('an abort during a run rejects with its reason only when no member of the process group is left, also a child that takes its time to end after SIGTERM', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const lingering = `trap '${sleep} 0.3; exit 0' TERM; while :; do ${sleep} 1; done`;
  const command = new Command(
    '/bin/sh',
    [
      '-c',
      `echo $$ > '${pids}'; /bin/sh -c "${lingering}" >/dev/null 2>&1 & wait`,
    ],
    { clock: createClock(), env: {} },
  );
  const controller = new AbortController();
  const reason = new Error('stop');
  const run = command.run({ signal: controller.signal });
  const target = await pidIn(pids, t.signal);
  const pgid = groupOf(target);
  try {
    // Act
    controller.abort(reason);
    await assert.rejects(run, (error) => error === reason);

    // Assert
    assert.equal(groupExists(pgid), false);
  } finally {
    killGroup(pgid);
  }
});

test('an abort of a run rejects with its reason once the group is gone, also while a child that left the group holds its stdout and stderr', async (t) => {
  // Arrange: a run that waited for the outputs would end with the child, and
  // one that waited out the grace would time out here.
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const source = `const child = require('node:child_process').spawn(${JSON.stringify(sleep)}, ['60'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
     require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n');
     setInterval(() => {}, 1000);`;
  const command = new Command(process.execPath, ['-e', source], {
    clock: globalThis,
    env: {},
    grace: 3_600_000,
  });
  const controller = new AbortController();
  const reason = new Error('stop');
  const run = command.run({ signal: controller.signal });
  const [pid, child] = await pidsIn(pids, t.signal);
  using _child = new Processes([child]);

  // Act
  controller.abort(reason);
  await assert.rejects(run, (error) => error === reason);

  // Assert
  assert.deepEqual([groupExists(pid), running(child)], [false, true]);
});

test('an abort of a process that ignores SIGTERM sends SIGKILL to its group when the given grace has passed on the clock', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const clock = createClock();
  const command = new Command(process.execPath, ['-e', ignoresTerm(pids)], {
    clock,
    env: {},
    grace: 7000,
  });
  const controller = new AbortController();
  const reason = new Error('stop');
  const run = command.run({ signal: controller.signal });
  const pid = await pidIn(pids, t.signal);
  try {
    // Act
    controller.abort(reason);
    const rejected = assert.rejects(run, (error) => error === reason);
    const killedAt = await clock.nextAsync();

    // Assert
    assert.equal(killedAt, 7000);
    await rejected;
    assert.equal(running(pid), false);
  } finally {
    if (running(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('the grace is 5 seconds when the command gives none', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const clock = createClock();
  const command = new Command(process.execPath, ['-e', ignoresTerm(pids)], {
    clock,
    env: {},
  });
  const controller = new AbortController();
  const run = command.run({ signal: controller.signal });
  const pid = await pidIn(pids, t.signal);
  try {
    // Act
    controller.abort(new Error('stop'));
    const rejected = assert.rejects(run, { message: 'stop' });
    const killedAt = await clock.nextAsync();

    // Assert
    assert.equal(killedAt, 5000);
    await rejected;
  } finally {
    if (running(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('a run whose parent is killed with SIGKILL ends, and so does its child', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { Command } from ${JSON.stringify(index)};
       await new Command('/bin/sh', ['-c', "echo $$ > '${pids}'; ${sleep} 30 & echo $! >> '${pids}'; wait"], { clock: globalThis, env: {} }).run();`,
    ],
    { stdio: 'ignore' },
  );
  const exited = once(parent, 'exit');
  using processes = new Processes(await pidsIn(pids, t.signal));

  // Act
  parent.kill('SIGKILL');
  await exited;

  // Assert
  assert.equal(await processes.gone(t.signal), true);
});

test('a process whose own PATH holds no sleep still starts a program, which then waits no grace (#8033)', async () => {
  // Arrange
  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { Command } from ${JSON.stringify(index)};
       const end = await new Command(process.execPath, ['-e', 'process.exit(7)'], { clock: globalThis, env: {} }).run();
       console.log(JSON.stringify(end));`,
    ],
    { env: { PATH: '/no-such-folder' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  parent.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  parent.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });

  // Act: 'close', not 'exit': at 'exit' the stdout pipe can still hold the line (#8709).
  const closed: unknown[] = await once(parent, 'close');
  const [code] = closed;

  // Assert
  assert.equal(code, 0, stderr);
  assert.match(stdout, /"exitCode":7/);
});

void test.each(
  [
    [{}, 'an empty environment'],
    [{ PATH: '/no-such-folder' }, 'a PATH that holds no sleep'],
  ] as const,
  ([env, given]) =>
    test(`when the parent is killed with SIGKILL, a process with ${given} that ignores SIGTERM gets SIGKILL from the keeper once the grace has passed`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('process-');
      const pids = join(folder.path, 'pids');
      const parent = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { Command } from ${JSON.stringify(index)};
         await new Command(process.execPath, ['-e', ${JSON.stringify(ignoresTerm(pids))}], { clock: globalThis, env: ${JSON.stringify(env)}, grace: 1000 }).run();`,
        ],
        { stdio: 'ignore' },
      );
      const exited = once(parent, 'exit');
      using processes = new Processes([await pidIn(pids, t.signal)]);

      // Act
      const killedAt = performance.now();
      parent.kill('SIGKILL');
      await exited;
      await processes.gone(t.signal);
      const ended = performance.now() - killedAt;

      // Assert
      assert.ok(ended >= 900, `it ended ${ended} ms after the kill`);
    }),
);
