import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';

import { createClock } from '@sinonjs/fake-timers';

import { poll } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  Command,
  type CommandOptions,
  type Process,
  ProcessEndedError,
  StartError,
  type StartOptions,
} from './index.ts';
import {
  Processes,
  groupExists,
  groupOf,
  killGroup,
  pidIn,
  pidsIn,
  programPath,
  running,
  writtenSoFar,
} from './testing/processes.ts';
import { Spawns } from './testing/spawns.ts';

const index = import.meta.resolve('./index.ts');
const sleep = await programPath('sleep');
const truth = await programPath('true');
const perl = await programPath('perl');

const node = (
  source: string,
  options: Partial<Pick<CommandOptions, 'grace' | 'clock'>> = {},
) =>
  new Command(process.execPath, ['-e', source], {
    clock: globalThis,
    env: {},
    name: 'the helper',
    ...options,
  });

/** A Node.js process with a child; both ignore SIGTERM, and it writes both pids. */
const ignoresTermWithChild = (pids: string) =>
  `process.on('SIGTERM', () => {});
   const child = require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
   require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + child.pid + '\\n');
   setInterval(() => {}, 1000);`;

/** A Perl program that forks a child that exits at once, then waits for its children until it has none. */
const REAPS_ALL_ITS_CHILDREN =
  'if (!(fork // die)) { exit 0 } 1 while wait() != -1; exit 0';

/**
 * A Perl process that forks X. X forks Y, leaves the group and never reaps Y,
 * so a SIGTERM to the group leaves only the zombie Y in it. X writes its pid
 * and the pid of Y.
 */
const LEAVES_A_ZOMBIE = String.raw`
if (fork // die) { sleep 1000; exit 0 }
open STDIN, '<', '/dev/null'; open STDOUT, '>', '/dev/null'; open STDERR, '>', '/dev/null';
my $y = fork // die;
if ($y == 0) { sleep 1000; exit 0 }
setpgrp(0, 0) or die;
open my $f, '>', $ARGV[0] or die; print $f "$$\n$y\n"; close $f;
sleep 1000;`;

/**
 * Writes two lines to `name` and runs on. Its child leaves the group, holds
 * `name`, writes to it at each SIGUSR2, and writes its pid to the file once it
 * can. When a write fails, it writes the code to `<file>.failed` and ends.
 */
const leavesAWriter = (name: 'stdout' | 'stderr', pids: string) => {
  const writer = `process.${name}.on('error', (error) => {
      require('node:fs').writeFileSync(${JSON.stringify(`${pids}.failed`)}, error.code);
      process.exit();
    });
    process.on('SIGUSR2', () => process.${name}.write('late\\nlast'));
    require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
    setTimeout(() => {}, 60_000);`;
  const stdio =
    name === 'stdout'
      ? ['ignore', 'inherit', 'ignore']
      : ['ignore', 'ignore', 'inherit'];
  return `process.${name}.write('one\\ntwo\\n', () =>
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { detached: true, stdio: ${JSON.stringify(stdio)} }));
    setInterval(() => {}, 1000);`;
};

/** Reads the stream now: what it gave so far, and whether it ends with no error. */
const readsAll = (stream: Readable) => {
  let read = '';
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    read += chunk;
  });
  return { lines: () => read.split('\n'), end: finished(stream) };
};

test('a start of a file that does not exist rejects with StartError, whose cause is ENOENT, naming the command', async () => {
  // Act
  const started = new Command('/nonexistent/zukhruf-tool', ['--token=secret'], {
    clock: globalThis,
    env: {},
    name: 'the uploader',
  }).start();

  // Assert
  await assert.rejects(started, (error) => {
    assert.ok(error instanceof StartError);
    assert.equal(Reflect.get(Object(error.cause), 'code'), 'ENOENT');
    assert.ok(error.message.includes('the uploader'));
    return true;
  });
});

test('a process that ends before its ready line rejects the start with ProcessEndedError, with the end and the stderr tail, naming the process but not its arguments', async () => {
  // Act
  const started = new Command(
    process.execPath,
    [
      '-e',
      "process.stderr.write('config missing'); process.exit(4)",
      '--',
      '--token=secret',
    ],
    { clock: globalThis, env: {}, name: 'the helper' },
  ).start({ ready: { line: 'ready' } });

  // Assert
  await assert.rejects(started, (error) => {
    assert.ok(error instanceof ProcessEndedError);
    assert.deepEqual(error.end, { exitCode: 4 });
    assert.equal(error.stderr, 'config missing');
    assert.match(error.message, /ended \(exit code 4\) before it was ready/);
    assert.ok(error.message.includes('the helper'));
    assert.ok(!error.message.includes('secret'));
    return true;
  });
});

test('an abort before the ready line rejects the start with its reason, and the group is empty when it settles', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const controller = new AbortController();
  const reason = new Error('gave up');
  const started = node(
    `require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); setInterval(() => {}, 1000);`,
  ).start({ ready: { line: 'ready' }, signal: controller.signal });
  const pid = await pidIn(pids, t.signal);
  const pgid = groupOf(pid);
  try {
    // Act
    controller.abort(reason);

    // Assert
    await assert.rejects(started, (error) => error === reason);
    assert.equal(groupExists(pgid), false);
  } finally {
    killGroup(pgid);
  }
});

test('an abort after the ready line stops the process, and its end is SIGTERM', async () => {
  // Arrange
  const controller = new AbortController();
  const started = await node(
    "console.log('ready'); setInterval(() => {}, 1000);",
  ).start({
    ready: { line: 'ready' },
    signal: controller.signal,
  });

  // Act
  controller.abort(new Error('stop now'));

  // Assert
  assert.deepEqual(await started.ended, { signal: 'SIGTERM' });
});

test('a start given an aborted signal rejects with its reason, and spawns no process', async () => {
  // Arrange
  const reason = new Error('the caller gave up');
  using spawns = new Spawns();

  // Act
  const started = spawns.run(() =>
    new Command(truth, [], {
      clock: globalThis,
      env: {},
    }).start({ signal: AbortSignal.abort(reason) }),
  );

  // Assert
  await assert.rejects(started, (error) => error === reason);
  assert.deepEqual(spawns.processes, []);
});

test('an abort that comes while the start is under way rejects it with its reason, and the process that it spawned is gone', async () => {
  // Arrange
  const reason = new Error('the caller gave up');
  const controller = new AbortController();
  // Act: the abort comes in the spawn, after the start found its file.
  using spawns = new Spawns(() => controller.abort(reason));
  const started = spawns.run(() =>
    node('setInterval(() => {}, 1000);').start({ signal: controller.signal }),
  );

  // Assert
  await assert.rejects(started, (error) => error === reason);
  assert.deepEqual(spawns.pids.map(groupExists), [false]);
});

test('a start whose signal aborts while the start looks up its file rejects with its reason, and spawns no process', async () => {
  // Arrange
  const reason = new Error('the caller gave up');
  const controller = new AbortController();
  using spawns = new Spawns();

  // Act: the lookup of the file awaits, so the abort lands in it.
  const started = spawns.run(() =>
    node('setInterval(() => {}, 1000);').start({ signal: controller.signal }),
  );
  controller.abort(reason);

  // Assert
  await assert.rejects(started, (error) => error === reason);
  assert.deepEqual(spawns.processes, []);
});

test("a process started with stdout and stderr 'inherit' writes to those of this program, and ended gives its end", async () => {
  // Arrange: this program is the parent, run with its stdout and stderr piped.
  const parent = new Command(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { Command } from ${JSON.stringify(index)};
      const child = await new Command(process.execPath, ['-e', "console.log('out'); console.error('err'); process.exit(4);"], { env: {}, clock: globalThis })
        .start({ stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });
      process.exit((await child.ended).exitCode);`,
    ],
    { clock: globalThis, env: process.env },
  );

  // Act
  const run = await parent.run();

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
    { exitCode: 4, stdout: 'out\n', stderr: 'err\n' },
  );
});

test("stdout 'inherit' has no ready line, and stdin has no 'inherit'", () => {
  // Assert: the process is in its own session, so its stdin would read the
  // terminal beside the shell, and nothing reads an inherited stdout (ADR 0011).
  const inherited: StartOptions<'pipe', 'inherit', 'inherit'> = {
    stdout: 'inherit',
    stderr: 'inherit',
  };
  const readyLine: StartOptions<'pipe', 'inherit'> = {
    stdout: 'inherit',
    // @ts-expect-error a ready line needs stdout 'pipe'
    ready: { line: 'x' },
  };
  // @ts-expect-error stdin has no 'inherit'
  const stdin: StartOptions<'inherit'> = { stdin: 'inherit' };
  // @ts-expect-error stdin has no 'inherit', also beside an inherited stdout
  const both: StartOptions<'inherit', 'inherit'> = {
    stdin: 'inherit',
    stdout: 'inherit',
  };
  assert.equal([inherited, readyLine, stdin, both].length, 4);
});

test('a stop of a frozen process wakes it, so its SIGTERM handler ends it before the grace', async (t) => {
  // Arrange: the program ends with exit code 0 at SIGTERM, and is frozen. The
  // grace is an hour, so a program that stays frozen times out here.
  await using started = await new Command(
    process.execPath,
    [
      '-e',
      "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); console.log('ready');",
    ],
    { clock: globalThis, env: {}, grace: 3_600_000 },
  ).start({ ready: { line: 'ready' }, signal: t.signal });
  started.signal('SIGSTOP');
  try {
    // Act
    const stopped = started.stop();
    await new Processes([started.pid]).gone(t.signal);

    // Assert
    assert.deepEqual(await stopped, { exitCode: 0 });
  } finally {
    killGroup(started.pid);
  }
});

test('signal() sends a signal to the program alone and gives true, so a child in its group keeps running', async (t) => {
  // Arrange: the program starts a sleep in its own group, writes its pid, and becomes a sleep.
  await using started = await new Command(
    '/bin/sh',
    [
      '-c',
      `${sleep} 30 </dev/null >/dev/null 2>&1 & echo $!; exec ${sleep} 30`,
    ],
    { clock: globalThis, env: {} },
  ).start({ signal: t.signal });
  let child = 0;
  for await (const line of started.lines()) {
    child = Number(line);
    break;
  }
  try {
    // Act
    const sent = started.signal('SIGUSR1');
    const end = await started.ended;

    // Assert
    assert.deepEqual(
      { sent, end, childRunning: running(child) },
      { sent: true, end: { signal: 'SIGUSR1' }, childRunning: true },
    );
  } finally {
    killGroup(started.pid);
  }
});

test('signal() after the end of the program gives false, and throws nothing', async (t) => {
  // Arrange
  const started = await new Command(truth, [], {
    clock: globalThis,
    env: {},
  }).start({ signal: t.signal });
  await started.ended;

  // Act
  const sent = started.signal('SIGTERM');

  // Assert
  assert.equal(sent, false);
});

test('signal() to the group reaches each member, so the program and its child are both frozen', async (t) => {
  // Arrange: the program starts a sleep in its own group, writes its pid, and becomes a sleep.
  await using started = await new Command(
    '/bin/sh',
    [
      '-c',
      `${sleep} 30 </dev/null >/dev/null 2>&1 & echo $!; exec ${sleep} 30`,
    ],
    { clock: globalThis, env: {} },
  ).start({ signal: t.signal });
  let child = 0;
  for await (const line of started.lines()) {
    child = Number(line);
    break;
  }
  const ps = (pid: number, field: 'stat' | 'args') =>
    execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], {
      encoding: 'utf8',
    }).trim();
  const state = (pid: number) => ps(pid, 'stat')[0];
  try {
    // A SIGSTOP to a member that is still between its fork and its exec can
    // be lost (probed 2026-11-28 on macOS), so both run sleep first.
    await poll(
      async () =>
        ps(started.pid, 'args') === `${sleep} 30` &&
        ps(child, 'args') === `${sleep} 30`
          ? true
          : undefined,
      { interval: 5, clock: globalThis, signal: t.signal },
    );

    // Act
    const sent = started.signal('SIGSTOP', { to: 'group' });

    // Assert: T is the state of a stopped process.
    const frozen = await poll(
      async () =>
        state(started.pid) === 'T' && state(child) === 'T' ? true : undefined,
      { interval: 5, clock: globalThis, signal: t.signal },
    );
    assert.deepEqual({ sent, frozen }, { sent: true, frozen: true });
  } finally {
    killGroup(started.pid);
  }
});

test('signal() to a group with no member left gives false, and throws nothing', async (t) => {
  // Arrange
  const started = await new Command(truth, [], {
    clock: globalThis,
    env: {},
  }).start({ signal: t.signal });
  await started.ended;
  await poll(async () => (groupExists(started.pid) ? undefined : true), {
    interval: 5,
    clock: globalThis,
    signal: t.signal,
  });

  // Act
  const sent = started.signal('SIGTERM', { to: 'group' });

  // Assert
  assert.equal(sent, false);
});

test('the arguments of a started program are in one process of the process list, the program, so a search by command line finds it once', async (t) => {
  // Arrange
  const marker = `marker-${crypto.randomUUID()}`;
  await using started = await new Command(
    process.execPath,
    ['-e', "console.log('up'); setInterval(() => {}, 1000)", marker],
    { clock: globalThis, env: {} },
  ).start({ ready: { line: 'up' }, signal: t.signal });

  // Act
  const withMarker = execFileSync('ps', ['-A', '-o', 'pid=,command='], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter((line) => line.includes(marker))
    .map((line) => Number(line.trim().split(/\s+/)[0]));

  // Assert: the watcher of the keeper would be a second pid here.
  assert.deepEqual(withMarker, [started.pid]);
});

test('the pid of a started process is the pid of the program that it started, so a signal to it reaches the program', async () => {
  // Arrange
  await using started = await node(
    "console.log(process.pid); process.stdin.once('data', () => {});",
  ).start();
  const own = Number(
    (await started.lines()[Symbol.asyncIterator]().next()).value,
  );

  assert.equal(started.pid, own);

  // Act
  process.kill(started.pid, 'SIGSTOP');
  process.kill(started.pid, 'SIGKILL');

  // Assert
  assert.deepEqual(await started.ended, { signal: 'SIGKILL' });
});

test('a started process whose parent is killed with SIGKILL ends, and so does its child', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { Command } from ${JSON.stringify(index)};
       await new Command('/bin/sh', ['-c', "echo $$ > '${pids}'; ${sleep} 1000 & echo $! >> '${pids}'; wait"], { clock: globalThis, env: {} }).start();
       setInterval(() => {}, 1000);`,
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

test('a process that ignores SIGTERM ends at the grace when its parent is killed with SIGKILL during a stop', async (t) => {
  // Arrange: the keeper waits the grace with the `sleep` on the PATH of the
  // parent. This one writes how long it was asked to sleep, and sleeps until
  // the test removes `hold`. The timer of the parent is an hour away, so only
  // the keeper can end the process.
  await using folder = await new TemporaryFiles().directory('process-', {
    files: { hold: '' },
  });
  const pids = join(folder.path, 'pids');
  const signals = join(folder.path, 'signals');
  const asked = join(folder.path, 'asked');
  const hold = join(folder.path, 'hold');
  await writeFile(
    join(folder.path, 'sleep'),
    `#!/bin/sh\necho "$1" > '${asked}'\nwhile [ -e '${hold}' ]; do ${sleep} 0.02; done\n`,
    { mode: 0o755 },
  );
  const program = `const fs = require('node:fs'); process.on('SIGTERM', () => fs.appendFileSync(${JSON.stringify(signals)}, 'SIGTERM\\n')); fs.writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); console.log('ready'); setInterval(() => {}, 1000);`;
  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { Command } from ${JSON.stringify(index)};
       const started = await new Command(process.execPath, ['-e', ${JSON.stringify(program)}], { clock: globalThis, env: {}, grace: 3_600_000 }).start({ ready: { line: 'ready' } });
       void started.stop();
       setInterval(() => {}, 1000);`,
    ],
    {
      env: { ...process.env, PATH: folder.path },
      stdio: 'ignore',
    },
  );
  const exited = once(parent, 'exit');
  try {
    const pid = await pidIn(pids, t.signal);
    using processes = new Processes([pid]);
    await poll(
      async () =>
        (await writtenSoFar(signals)).startsWith('SIGTERM\n')
          ? true
          : undefined,
      { interval: 20, clock: globalThis, signal: t.signal },
    );
    const askedBeforeTheKill = await writtenSoFar(asked);

    // Act
    parent.kill('SIGKILL');
    await exited;
    const grace = await poll(
      async () => {
        const seconds = await writtenSoFar(asked);
        if (seconds.endsWith('\n')) return seconds;
        return running(pid) ? undefined : 'it ended before the grace began';
      },
      { interval: 20, clock: globalThis, signal: t.signal },
    );
    const inTheGrace = running(pid);
    await rm(hold);

    // Assert
    assert.deepEqual(
      { askedBeforeTheKill, grace, inTheGrace },
      { askedBeforeTheKill: '', grace: '3600\n', inTheGrace: true },
    );
    assert.equal(await processes.gone(t.signal), true);
  } finally {
    parent.kill('SIGKILL');
  }
});

test('a started program that waits for all its children, after it forked a short one, ends by itself with exit code 0', async (t) => {
  // Arrange
  await using started = await new Command(
    perl,
    ['-e', REAPS_ALL_ITS_CHILDREN],
    {
      clock: globalThis,
      env: {},
    },
  ).start({ signal: t.signal });

  // Act
  const end = await started.ended;

  // Assert
  assert.deepEqual(end, { exitCode: 0 });
});

test('the group of a started process that ends by itself empties after ended settles, while this program runs on', async (t) => {
  // Arrange
  await using started = await node(
    "process.stdin.once('data', () => process.exit(0));",
  ).start();
  const leads = groupOf(started.pid) === started.pid;

  // Act
  started.stdin.end('end\n');
  await started.ended;

  // Assert
  assert.equal(leads, true);
  const empty = await poll(
    async () => (groupExists(started.pid) ? undefined : true),
    {
      interval: 5,
      clock: globalThis,
      signal: t.signal,
    },
  );
  assert.equal(empty, true);
});

void test.each(
  [
    [
      '"ready", a whole line equal to it',
      'ready',
      ['starting', 'not ready yet', 'ready now', 'is ready', 'READY'],
    ],
    [
      '/^listening on \\d+$/',
      /^listening on \d+$/,
      ['starting', 'listening on port', 'listening on 4321 now'],
    ],
  ] as const,
  ([name, line, printed]) =>
    test(`with the ready line ${name}, a process that prints ${JSON.stringify(printed)} and ends rejects the start with ProcessEndedError`, async () => {
      // Act
      const started = node(
        printed.map((one) => `console.log(${JSON.stringify(one)});`).join(' '),
      ).start({ ready: { line } });

      // Assert
      await assert.rejects(started, (error) => {
        assert.ok(error instanceof ProcessEndedError);
        assert.deepEqual(error.end, { exitCode: 0 });
        return true;
      });
    }),
);

test('a ready line as a regular expression resolves the start at the first line that matches, and readyLine is that whole line', async () => {
  // Act
  await using started = await node(
    "console.log('starting'); console.log('listening on 4321 (http)'); console.log('listening on 9999'); setInterval(() => {}, 1000);",
  ).start({ ready: { line: /^listening on \d+/ } });

  // Assert
  assert.equal(started.readyLine, 'listening on 4321 (http)');
});

test('lines() after a ready line gives every line from the first one, the ready line too', async () => {
  // Arrange
  await using started = await node(
    "console.log('starting'); console.log('ready'); console.log('working');",
  ).start({ ready: { line: 'ready' } });

  // Act
  const lines = await Array.fromAsync(started.lines());

  // Assert
  assert.deepEqual(lines, ['starting', 'ready', 'working']);
});

test('(types) a started process has readyLine only when its start was given a ready line', () => {
  // Assert: only the type checker reads these starts, so none runs.
  const typed = async (
    command: Command,
    options: StartOptions,
  ): Promise<unknown[]> => {
    const atLine = await command.start({
      stdin: 'ignore',
      stderr: 'stream',
      ready: { line: 'x' },
    });
    const atOnce = await command.start();
    const perhaps = await command.start(options);
    const readyLine: string = atLine.readyLine;
    // @ts-expect-error the other options still type the process: stdin 'ignore' gives no stdin
    const stdin: unknown = atLine.stdin;
    // @ts-expect-error a start with no ready waited for no line
    const onceLine: unknown = atOnce.readyLine;
    // @ts-expect-error these options may hold no ready line
    const perhapsLine: unknown = perhaps.readyLine;
    return [
      readyLine,
      atLine.lines(),
      atLine.stderr,
      stdin,
      onceLine,
      perhapsLine,
    ];
  };
  assert.equal(typeof typed, 'function');
});

test('a start with no ready line resolves while the process runs', async () => {
  // Act
  await using started = await node('setInterval(() => {}, 1000);').start();

  // Assert
  assert.equal(running(started.pid), true);
});

test('stop() sends SIGTERM to the group and resolves with the end, which ended gives too', async () => {
  // Arrange
  const started = await node('setInterval(() => {}, 1000);').start();

  // Act
  const end = await started.stop();

  // Assert
  assert.deepEqual(
    [end, await started.ended],
    [{ signal: 'SIGTERM' }, { signal: 'SIGTERM' }],
  );
});

void test.each(
  [
    ['the given grace of 3 seconds', { grace: 3000 }, 3000],
    ['5 seconds when the command gives no grace', {}, 5000],
  ] as const,
  ([name, options, killedAtGrace]) =>
    test(`stop() of a process that ignores SIGTERM sends SIGKILL to its group at ${name} on the clock, and its child ends too`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('process-');
      const pids = join(folder.path, 'pids');
      const clock = createClock();
      const started = await node(ignoresTermWithChild(pids), {
        ...options,
        clock,
      }).start();
      using processes = new Processes(await pidsIn(pids, t.signal));

      // Act
      const stopped = started.stop();
      const killedAt = await clock.nextAsync();

      // Assert
      assert.equal(killedAt, killedAtGrace);
      assert.deepEqual(await stopped, { signal: 'SIGKILL' });
      assert.equal(await processes.gone(t.signal), true);
    }),
);

test('the disposal stops the process and resolves when the group is empty, also with a member that ends after the keeper, and stdout has ended', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const lingering = `trap '${sleep} 0.3; exit 0' TERM; while :; do ${sleep} 1; done`;
  const started = await new Command(
    '/bin/sh',
    [
      '-c',
      `echo $$ > '${pids}'; /bin/sh -c "${lingering}" >/dev/null 2>&1 & wait`,
    ],
    { clock: globalThis, env: {} },
  ).start();
  const pgid = groupOf(await pidIn(pids, t.signal));
  try {
    // Act
    await started[Symbol.asyncDispose]();

    // Assert
    const lines = await Array.fromAsync(started.lines());
    assert.deepEqual([groupExists(pgid), lines], [false, []]);
  } finally {
    killGroup(pgid);
  }
});

test('stop() resolves with the end at the grace when only a zombie is left in the group, whose parent left the group and never reaps it', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const pids = join(folder.path, 'pids');
  const clock = createClock();
  const started = await new Command(perl, ['-e', LEAVES_A_ZOMBIE, pids], {
    clock,
    env: {},
    grace: 2000,
  }).start();
  const [parent] = await pidsIn(pids, t.signal);
  try {
    // Act
    const stopped = started.stop().then((end) => ({ end, at: clock.now }));
    await started.ended;
    await clock.tickAsync(2000);

    // Assert
    assert.deepEqual(await stopped, { end: { signal: 'SIGTERM' }, at: 2000 });
  } finally {
    killGroup(started.pid);
    process.kill(parent, 'SIGKILL');
  }
});

void test.each(
  [
    [
      'a piped stdout, whose reader waits in lines(),',
      'stdout',
      async (command: Command) => {
        const started = await command.start();
        const lines: string[] = [];
        const end = (async () => {
          for await (const line of started.lines()) lines.push(line);
        })();
        return { started, lines: () => lines, end };
      },
    ],
    [
      "a 'stream' stdout",
      'stdout',
      async (command: Command) => {
        const started = await command.start({ stdout: 'stream' });
        return { started, ...readsAll(started.stdout) };
      },
    ],
    [
      'only a piped stderr',
      'stderr',
      async (command: Command) => {
        const started = await command.start();
        const lines = () => started.stderrTail().split('\n');
        return { started, lines, end: Promise.resolve() };
      },
    ],
    [
      "only a 'stream' stderr",
      'stderr',
      async (command: Command) => {
        const started = await command.start({ stderr: 'stream' });
        return { started, ...readsAll(started.stderr) };
      },
    ],
  ] as const,
  ([held, name, start]) =>
    test(`a stop while a child outside the group holds ${held} reads on until the grace has passed on the clock since the group was gone, and then gives the end; the reader gets every line and an ordinary end, and the next write of the child fails`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('process-');
      const pids = join(folder.path, 'pids');
      const clock = createClock();
      const { started, lines, end } = await start(
        node(leavesAWriter(name, pids), { clock, grace: 3000 }),
      );
      const writer = await pidIn(pids, t.signal);
      using processes = new Processes([writer]);
      const once = (done: () => boolean) =>
        poll(async () => (done() ? true : undefined), {
          interval: 5,
          clock: globalThis,
          signal: t.signal,
        });

      // Act: the stop sees the empty group at once, or at its next poll, 10 ms
      // later on the clock. So the grace ends at 3000 or at 3010.
      const stopped = started.stop();
      await started.exited;
      await once(() => !groupExists(started.pid));
      await clock.tickAsync(2999);
      process.kill(writer, 'SIGUSR2');
      await once(() => lines().includes('late'));
      await clock.tickAsync(11);

      // Assert
      assert.deepEqual(await stopped, { signal: 'SIGTERM' });
      await end;
      assert.deepEqual(lines(), ['one', 'two', 'late', 'last']);
      process.kill(writer, 'SIGUSR2');
      await processes.gone(t.signal);
      assert.match(
        await writtenSoFar(`${pids}.failed`),
        /^(EPIPE|ECONNRESET)$/,
      );
    }),
);

void test.each(
  [
    ['a piped', (command: Command): Promise<Process> => command.start()],
    [
      "a 'stream'",
      (command: Command): Promise<Process> =>
        command.start({ stdout: 'stream' }),
    ],
  ] as const,
  ([name, start]) =>
    test(`exited gives the end when the program has exited, while a child in its group still holds ${name} stdout; ended gives it once the child is gone`, async (t) => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('process-');
      const pids = join(folder.path, 'pids');

      // Act
      await using started = await start(
        new Command(
          '/bin/sh',
          [
            '-c',
            `echo $$ > '${pids}'; ${sleep} 60 & echo $! >> '${pids}'; exit 3`,
          ],
          { clock: globalThis, env: {} },
        ),
      );
      const [, child] = await pidsIn(pids, t.signal);
      const exited = await started.exited;

      // Assert
      assert.deepEqual([exited, running(child)], [{ exitCode: 3 }, true]);
      process.kill(child, 'SIGKILL');
      assert.deepEqual(await started.ended, { exitCode: 3 });
    }),
);

test("exited gives the end when the program has exited and the caller has left its 'stream' stdout unread; ended gives it once the caller has read it", async () => {
  // Arrange: 150,000 bytes fit in the buffers, so the program ends with no reader.
  await using started = await node(
    "process.exitCode = 3; process.stdout.write('x'.repeat(150_000));",
  ).start({ stdout: 'stream' });

  // Act
  const first = await Promise.race([
    started.exited.then((end) => ({ exited: end })),
    started.ended.then((end) => ({ ended: end })),
  ]);
  const read = await buffer(started.stdout);

  // Assert
  assert.deepEqual(
    [first, read.length, await started.ended],
    [{ exited: { exitCode: 3 } }, 150_000, { exitCode: 3 }],
  );
});

test('ended settles once with the end when the process ends by itself, and a second read gives the same end', async () => {
  // Arrange
  const started = await node('process.exit(3);').start();

  // Act
  const first = await started.ended;
  const second = await started.ended;

  // Assert
  assert.deepEqual([first, second], [{ exitCode: 3 }, { exitCode: 3 }]);
});

test('a started process gets the given environment and nothing else', async () => {
  // Arrange
  await using started = await new Command('/usr/bin/env', [], {
    clock: globalThis,
    env: { ZUKHRUF_GIVEN: 'yes', ZUKHRUF_LEFT_OUT: undefined },
  }).start();

  // Act
  const lines = await Array.fromAsync(started.lines());

  // Assert
  assert.deepEqual(lines, ['ZUKHRUF_GIVEN=yes']);
});

test('a start whose arguments pass the limit of the system rejects with StartError, whose cause is E2BIG, naming the command', async () => {
  // Arrange
  const limit = Number(
    execFileSync('getconf', ['ARG_MAX'], { encoding: 'utf8' }),
  );
  const args = Array.from(
    { length: Math.ceil(limit / 1024) + 1 },
    () => `--token=${'x'.repeat(1016)}`,
  );

  // Act
  const started = new Command(process.execPath, args, {
    clock: globalThis,
    env: {},
    name: 'the uploader',
  }).start();

  // Assert
  await assert.rejects(started, (error) => {
    assert.ok(error instanceof StartError);
    assert.equal(Reflect.get(Object(error.cause), 'code'), 'E2BIG');
    assert.ok(error.message.includes('the uploader'));
    return true;
  });
});
