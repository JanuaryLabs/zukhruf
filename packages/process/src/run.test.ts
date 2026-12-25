import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { poll } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';

import { Command, StartError } from './index.ts';
import { node } from './testing/node.ts';
import {
  groupExists,
  killGroup,
  programPath,
  running,
} from './testing/processes.ts';

const sleep = await programPath('sleep');
const cat = await programPath('cat');
const perl = await programPath('perl');
const ps = await programPath('ps');

/** A Perl program that forks a child that exits at once, then waits for its children until it has none. */
const REAPS_ALL_ITS_CHILDREN =
  'if (!(fork // die)) { exit 0 } 1 while wait() != -1; exit 0';

test('a run of a file that is not executable rejects with StartError, whose cause is EACCES', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const file = join(folder.path, 'tool');
  await writeFile(file, '#!/bin/sh\necho ran\n');
  await chmod(file, 0o644);

  // Act
  const run = new Command(file, [], { clock: globalThis, env: {} }).run();

  // Assert
  await assert.rejects(run, (error) => {
    assert.ok(error instanceof StartError);
    assert.equal(Reflect.get(Object(error.cause), 'code'), 'EACCES');
    return true;
  });
});

test('a name with no slash is found on the PATH of the given environment, not on the PATH of this process', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  await writeFile(join(folder.path, 'zukhruf-tool'), '#!/bin/sh\necho found\n');
  await chmod(join(folder.path, 'zukhruf-tool'), 0o755);

  // Act
  const onGivenPath = await new Command('zukhruf-tool', [], {
    clock: globalThis,
    env: { PATH: folder.path },
  }).run();
  const notOnGivenPath = new Command('node', [], {
    clock: globalThis,
    env: { PATH: '' },
  }).run();

  // Assert
  assert.equal(onGivenPath.stdout, 'found\n');
  await assert.rejects(notOnGivenPath, (error) => {
    assert.ok(error instanceof StartError);
    assert.equal(Reflect.get(Object(error.cause), 'code'), 'ENOENT');
    return true;
  });
});

test('a name with no slash is found under a relative folder of the PATH from the cwd of the command, not from the cwd of this process (#8077)', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  await mkdir(join(folder.path, 'bin'));
  await writeFile(
    join(folder.path, 'bin', 'zukhruf-tool'),
    '#!/bin/sh\necho found\n',
  );
  await chmod(join(folder.path, 'bin', 'zukhruf-tool'), 0o755);

  // Act
  const run = await new Command('zukhruf-tool', [], {
    clock: globalThis,
    env: { PATH: 'bin' },
    cwd: folder.path,
  }).run();

  // Assert
  assert.equal(run.stdout, 'found\n');
});

test('a name with a slash is found at its path from the cwd of the command', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  await writeFile(join(folder.path, 'tool'), '#!/bin/sh\necho here\n');
  await chmod(join(folder.path, 'tool'), 0o755);

  // Act
  const run = await new Command('./tool', [], {
    clock: globalThis,
    env: {},
    cwd: folder.path,
  }).run();

  // Assert
  assert.equal(run.stdout, 'here\n');
});

test('a run that a SIGTERM ends resolves with the signal and no exit code', async () => {
  // Act
  const run = await node("process.kill(process.pid, 'SIGTERM');").run();

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, signal: run.signal },
    { exitCode: undefined, signal: 'SIGTERM' },
  );
});

test('a run that exits with 130 ends with exit code 130', async () => {
  // Act
  const run = await node('process.exit(130);').run();

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, signal: run.signal },
    { exitCode: 130, signal: undefined },
  );
});

test('a run of a program that waits for all its children, after it forked a short one, resolves with exit code 0', async (t) => {
  // Act
  const run = await new Command(perl, ['-e', REAPS_ALL_ITS_CHILDREN], {
    clock: globalThis,
    env: {},
  }).run({ signal: t.signal });

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, signal: run.signal },
    { exitCode: 0, signal: undefined },
  );
});

test('the group of a run empties after the run resolves, while this program runs on', async (t) => {
  // Act
  const run = await node(
    `console.log(process.pid, require('node:child_process').execFileSync(${JSON.stringify(ps)}, ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim());`,
  ).run();

  // Assert
  const [pid = 0, pgid = -1] = run.stdout.trim().split(' ').map(Number);
  assert.equal(pgid, pid);
  const empty = await poll(async () => (groupExists(pgid) ? undefined : true), {
    interval: 5,
    clock: globalThis,
    signal: t.signal,
  });
  assert.equal(empty, true);
});

test('a child that a run leaves in its group when the program exits by itself keeps running, alone in the group', async (t) => {
  // Arrange: the program starts a sleep in its own group, with no stream of the run, and exits.
  const run = await new Command(
    '/bin/sh',
    ['-c', `${sleep} 30 </dev/null >/dev/null 2>&1 & echo $! $$`],
    { clock: globalThis, env: {}, grace: 100 },
  ).run();
  const [child = 0, pgid = 0] = run.stdout.trim().split(' ').map(Number);
  try {
    // Act: wait until no member but the child is left: the watcher exits
    // either way, at once or after it signalled the group.
    const members = await poll(
      async () => {
        const inGroup = execFileSync('ps', ['-A', '-o', 'pid=,pgid='], {
          encoding: 'utf8',
        })
          .split('\n')
          .map((line) => line.trim().split(/\s+/).map(Number))
          .filter(([, group]) => group === pgid)
          .map(([pid]) => pid);
        return inGroup.every((pid) => pid === child) ? inGroup : undefined;
      },
      { interval: 5, clock: globalThis, signal: t.signal },
    );

    // Assert
    assert.deepEqual(
      { members, running: running(child) },
      { members: [child], running: true },
    );
  } finally {
    killGroup(pgid);
  }
});

test('a run that a SIGINT ends resolves with the signal and no exit code', async () => {
  // Act
  const run = await node("process.kill(process.pid, 'SIGINT');").run();

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, signal: run.signal },
    { exitCode: undefined, signal: 'SIGINT' },
  );
});

test('a run keeps the whole output when it is more than 100 MB, as Go cmd.Output does', async () => {
  // Act
  const run = await node(
    "process.stdout.write('a'.repeat(100_000_001));",
  ).run();

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, signal: run.signal, length: run.stdout.length },
    { exitCode: 0, signal: undefined, length: 100_000_001 },
  );
});

test('output holds all of stdout and stderr, each in the order written, with a line of stderr between the parts of stdout that this program read before and after it, and the text keeps its last newline', async () => {
  // Arrange: a pipe does not hold 4 MiB, so this program has read most of the
  // first part when the line of stderr comes, and the second part comes after.
  const part = 4 * 1024 * 1024;
  const command = node(
    `process.stdout.write('a'.repeat(${part}), () => process.stderr.write('b\\n', () => process.stdout.write('c'.repeat(${part}) + '\\n')));`,
  );

  // Each repeated letter with its count, so a failure does not print 8 MiB.
  const counted = (text: string) =>
    text.replace(
      /(a|c)\1*/g,
      (letters, letter: string) => `${letter}*${letters.length} `,
    );

  // Act
  const { stdout, stderr, output } = await command.run();

  // Assert
  assert.equal(stderr, 'b\n');
  assert.equal(counted(stdout), `a*${part} c*${part} \n`);
  assert.equal(counted(output.replace(stderr, '')), counted(stdout));
  const at = output.indexOf(stderr);
  assert.ok(at > 0, `stderr is at ${at} of output, before all of stdout`);
  assert.ok(
    at < stdout.length,
    `stderr is at ${at} of output, after all of stdout`,
  );
});

test('a run resolves with what a child of the process wrote before the streams closed', async () => {
  // Act
  const run = await new Command(
    '/bin/sh',
    ['-c', `(${sleep} 0.3; echo late) & echo early`],
    { clock: globalThis, env: {} },
  ).run();

  // Assert
  assert.equal(run.stdout, 'early\nlate\n');
});

test('the process gets the given environment and nothing else: no variable of this process, none of the shell, no undefined value', async () => {
  // Act
  const run = await new Command('/usr/bin/env', [], {
    clock: globalThis,
    env: { ZUKHRUF_GIVEN: 'yes', ZUKHRUF_LEFT_OUT: undefined },
  }).run();

  // Assert
  assert.equal(run.stdout, 'ZUKHRUF_GIVEN=yes\n');
});

test('a PWD and a SHLVL that the caller gives reach the process with the caller values', async () => {
  // Act
  const run = await new Command('/usr/bin/env', [], {
    clock: globalThis,
    env: { PWD: '/given/folder', SHLVL: '7' },
  }).run();

  // Assert
  assert.deepEqual(run.stdout.split('\n').filter(Boolean).toSorted(), [
    'PWD=/given/folder',
    'SHLVL=7',
  ]);
});

test('input reaches stdin, as text and as bytes, and then stdin ends', async () => {
  // Arrange
  const reads = new Command(cat, [], { clock: globalThis, env: {} });

  // Act
  const text = await reads.run({ input: 'as text\n' });
  const bytes = await reads.run({
    input: new TextEncoder().encode('as bytes\n'),
  });

  // Assert
  assert.deepEqual([text.stdout, bytes.stdout], ['as text\n', 'as bytes\n']);
});

test('without input, stdin ends at once, so a process that reads it does not wait', async () => {
  // Act
  const run = await new Command(cat, [], {
    clock: globalThis,
    env: {},
  }).run();

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, stdout: run.stdout },
    { exitCode: 0, stdout: '' },
  );
});

test('a run with cwd runs in that folder', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');

  // Act
  const run = await node('console.log(process.cwd())').run();
  const inFolder = await new Command(
    process.execPath,
    ['-e', 'console.log(process.cwd())'],
    { clock: globalThis, env: {}, cwd: folder.path },
  ).run();

  // Assert
  assert.equal(inFolder.stdout, `${await realpath(folder.path)}\n`);
  assert.notEqual(run.stdout, inFolder.stdout);
});

test('a run that exits with 3 resolves with exit code 3 and no signal, and keeps its stdout and stderr', async () => {
  // Arrange
  const command = new Command(
    process.execPath,
    [
      '-e',
      "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3;",
    ],
    { clock: globalThis, env: {} },
  );

  // Act
  const run = await command.run();

  // Assert
  assert.deepEqual(
    {
      exitCode: run.exitCode,
      signal: run.signal,
      stdout: run.stdout,
      stderr: run.stderr,
    },
    { exitCode: 3, signal: undefined, stdout: 'out', stderr: 'err' },
  );
});

test('a StartError names the name of the command and its file, and never its arguments', async () => {
  // Arrange
  const named = new Command('/nonexistent/zukhruf-tool', ['--token=secret'], {
    clock: globalThis,
    env: {},
    name: 'the uploader',
  });
  const unnamed = new Command('/nonexistent/zukhruf-tool', ['--token=secret'], {
    clock: globalThis,
    env: {},
  });

  // Act
  const messages = await Promise.all(
    [named, unnamed].map((command) =>
      command.run().then(
        () => assert.fail('the run resolved'),
        (error: unknown) => {
          assert.ok(error instanceof StartError);
          return error.message;
        },
      ),
    ),
  );

  // Assert
  assert.deepEqual(
    messages.map((message) => [
      message.includes('the uploader'),
      message.includes('/nonexistent/zukhruf-tool'),
      message.includes('secret'),
    ]),
    [
      [true, true, false],
      [false, true, false],
    ],
  );
});

test('a name on the PATH whose file is not executable rejects with StartError, whose cause is EACCES', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  await writeFile(join(folder.path, 'zukhruf-tool'), '#!/bin/sh\necho ran\n');
  await chmod(join(folder.path, 'zukhruf-tool'), 0o644);

  // Act
  const run = new Command('zukhruf-tool', [], {
    clock: globalThis,
    env: { PATH: folder.path },
  }).run();

  // Assert
  await assert.rejects(run, (error) => {
    assert.ok(error instanceof StartError);
    assert.equal(Reflect.get(Object(error.cause), 'code'), 'EACCES');
    return true;
  });
});

test('a run whose arguments pass the limit of the system rejects with StartError, whose cause is E2BIG, naming the command but not its arguments', async () => {
  // Arrange
  const limit = Number(
    execFileSync('getconf', ['ARG_MAX'], { encoding: 'utf8' }),
  );
  const args = Array.from(
    { length: Math.ceil(limit / 1024) + 1 },
    () => `--token=${'x'.repeat(1016)}`,
  );

  // Act
  const run = new Command(process.execPath, args, {
    clock: globalThis,
    env: {},
    name: 'the uploader',
  }).run();

  // Assert
  await assert.rejects(run, (error) => {
    assert.ok(error instanceof StartError);
    assert.equal(Reflect.get(Object(error.cause), 'code'), 'E2BIG');
    assert.ok(error.message.includes('the uploader'));
    assert.ok(!error.message.includes('--token'));
    return true;
  });
});
