import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { constants, getPriority } from 'node:os';
import { dirname, join } from 'node:path';
import { inspect } from 'node:util';

import { createClock } from '@sinonjs/fake-timers';

import { poll } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  Command,
  NodeCommand,
  type NodeProcess,
  SpawnRefusedError,
} from './index.ts';
import { Keeper } from './keeper.ts';
import { moduleArgs } from './testing/node.ts';
import {
  Processes,
  groupExists,
  killGroup,
  programPath,
  writtenSoFar,
} from './testing/processes.ts';
import { Spawns } from './testing/spawns.ts';

const index = import.meta.resolve('./index.ts');
const perl = await programPath('perl');

/** Each name that the text of the keeper assigns, also by `read` and `for`. */
const ASSIGNED = new Set(
  Array.from(
    new Keeper({}).script.matchAll(
      /\b([a-z_]\w*):?=|\b(?:read(?: -\w+)*|for) +([a-z_]\w*)/gi,
    ),
    ([, assigned, read]) => assigned ?? read ?? '',
  ),
);

void test.each([...ASSIGNED], (name) =>
  test(`a variable ${name} that the caller gives reaches the program with the caller's value, and nothing comes with it, though the keeper assigns the name`, async () => {
    // Act
    const run = await new Command('/usr/bin/env', [], {
      clock: globalThis,
      env: { [name]: 'mine' },
    }).run();

    // Assert
    assert.equal(run.stdout, `${name}=mine\n`);
  }),
);

/**
 * Variables that dash, bash, zsh, busybox ash or the linker reads, changes or
 * drops, each with a value that shows it: SHELLOPTS=noexec runs no command.
 */
const READ_ON_THE_WAY = [
  ...[
    'ARGV0',
    'BASH',
    'BASHOPTS',
    'BASHPID',
    'BASH_ARGV0',
    'BASH_COMMAND',
    'BASH_COMPAT',
    'BASH_ENV',
    'BASH_EXECUTION_STRING',
    'BASH_MONOSECONDS',
    'BASH_SUBSHELL',
    'BASH_VERSINFO',
    'BASH_VERSION',
    'BASH_XTRACEFD',
    'CDPATH',
    'COMP_WORDBREAKS',
    'CPUTYPE',
    'ENV',
    'EPOCHREALTIME',
    'EPOCHSECONDS',
    'GLIBC_TUNABLES',
    'HISTCMD',
    'IFS',
    'KEEPER_0',
    'LC_ALL',
    'LD_DEBUG',
    'LD_PRELOAD',
    'LINENO',
    'LOGNAME',
    'MACHTYPE',
    'MALLOC_CHECK_',
    'OLDPWD',
    'OPTERR',
    'OPTIND',
    'OSTYPE',
    'PATH',
    'POSIXLY_CORRECT',
    'PPID',
    'PS1',
    'PS2',
    'PS4',
    'PWD',
    'RANDOM',
    'SHLVL',
    'SRANDOM',
    'TTY',
    'VENDOR',
    'ZSH_ARGZERO',
    'ZSH_EXECUTION_STRING',
    'ZSH_NAME',
    'ZSH_PATCHLEVEL',
    'ZSH_VERSION',
    '_',
    'signals',
  ].map((name) => [name, 'mine'] as const),
  ['SHELLOPTS', 'noexec'],
  ['TMOUT', '1'],
] as const;

void test.each(READ_ON_THE_WAY, ([name, value]) =>
  test(`a program with ${name}=${value} runs and gets that variable alone, and its stderr holds what a direct spawn gives`, async () => {
    // Arrange: the linker prints a bad value of its own variables.
    const env = { [name]: value };
    const direct = spawnSync('/usr/bin/env', [], { env, encoding: 'utf8' });

    // Act
    const run = await new Command('/usr/bin/env', [], {
      clock: globalThis,
      env,
    }).run();

    // Assert
    assert.deepEqual(
      { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
      { exitCode: 0, stdout: `${name}=${value}\n`, stderr: direct.stderr },
    );
  }),
);

test('a program that writes nothing to its stderr has an empty stderr: the shell that starts it adds no line of its own', async () => {
  // Arrange: bash 3.2, the /bin/sh of macOS, complains where the other shells do not.
  const command = new Command(perl, ['-e', 'exit 0'], {
    clock: globalThis,
    env: {},
  });

  // Act
  const run = await command.run();

  // Assert
  assert.deepEqual(
    { exitCode: run.exitCode, stderr: run.stderr },
    { exitCode: 0, stderr: '' },
  );
});

test('the variables KEEPER_0 and KEEPER_2 of the caller reach the program next to two that the shell does not get, though the keeper carries those under such names', async () => {
  // Act
  const run = await new Command('/usr/bin/env', [], {
    clock: globalThis,
    env: { PWD: '/mine', KEEPER_0: 'mine', KEEPER_2: 'too', IFS: ':' },
  }).run();

  // Assert
  assert.deepEqual(run.stdout.trimEnd().split('\n').toSorted(), [
    'IFS=:',
    'KEEPER_0=mine',
    'KEEPER_2=too',
    'PWD=/mine',
  ]);
});

/** ld.so(8), the tunables of mallopt(3), and one name of the linker of macOS. */
const READ_BY_A_LINKER = [
  'DYLD_INSERT_LIBRARIES',
  'GLIBC_TUNABLES',
  'LD_ASSUME_KERNEL',
  'LD_AUDIT',
  'LD_BIND_NOT',
  'LD_BIND_NOW',
  'LD_DEBUG',
  'LD_DEBUG_OUTPUT',
  'LD_DYNAMIC_WEAK',
  'LD_HWCAP_MASK',
  'LD_LIBRARY_PATH',
  'LD_ORIGIN_PATH',
  'LD_PREFER_MAP_32BIT_EXEC',
  'LD_PRELOAD',
  'LD_PROFILE',
  'LD_PROFILE_OUTPUT',
  'LD_SHOW_AUXV',
  'LD_TRACE_LOADED_OBJECTS',
  'LD_TRACE_PRELINKING',
  'LD_USE_LOAD_BIAS',
  'LD_VERBOSE',
  'LD_WARN',
  'MALLOC_ARENA_MAX',
  'MALLOC_ARENA_TEST',
  'MALLOC_CHECK_',
  'MALLOC_MMAP_MAX_',
  'MALLOC_MMAP_THRESHOLD_',
  'MALLOC_PERTURB_',
  'MALLOC_TOP_PAD_',
  'MALLOC_TRIM_THRESHOLD_',
];

test('the shell of the keeper gets no variable that a linker reads', () => {
  // Act: most of them change nothing that a program can see.
  const { env } = new Keeper(
    Object.fromEntries(READ_BY_A_LINKER.map((name) => [name, 'mine'])),
  );

  // Assert
  assert.deepEqual(
    READ_BY_A_LINKER.filter((name) => name in env),
    [],
  );
});

test('a program that runs for longer than the TMOUT of its environment runs to its end', async () => {
  // Arrange: bash ends a read after TMOUT seconds.
  const command = new Command(perl, ['-e', 'sleep 2; print "whole"'], {
    clock: globalThis,
    env: { TMOUT: '1' },
  });

  // Act
  const run = await command.run();

  // Assert
  assert.deepEqual([run.signal, run.stdout], [undefined, 'whole']);
});

test('the PATH of the caller does not choose the programs that the keeper runs', async () => {
  // Arrange: envfs, on NixOS, finds /usr/bin/env on the PATH of the process
  // that opens it. The program needs no other file.
  await using folder = await new TemporaryFiles().directory('process-');
  for (const name of ['env', 'sh', 'sleep', 'kill'])
    await writeFile(
      join(folder.path, name),
      `#!${perl}\nprint 'a program of the caller';\n`,
      { mode: 0o755 },
    );

  // Act
  const run = await new Command(perl, ['-e', 'print $ENV{PATH}'], {
    clock: globalThis,
    env: { PATH: folder.path },
  }).run();

  // Assert
  assert.equal(run.stdout, folder.path);
});

test('a program gets the NODE_V8_COVERAGE of this program when the caller does not name it, and the value of the caller when it does', async () => {
  // Arrange: Node.js adds the variable to each child, and writes to its folder.
  await using folder = await new TemporaryFiles().directory('process-');
  const parent = new Command(
    process.execPath,
    moduleArgs(
      `import { Command } from ${JSON.stringify(index)};
       for (const env of [{}, { NODE_V8_COVERAGE: 'mine' }]) {
         const run = await new Command('/usr/bin/env', [], { clock: globalThis, env }).run();
         process.stdout.write(run.stdout);
       }`,
    ),
    { clock: globalThis, env: { NODE_V8_COVERAGE: folder.path } },
  );

  // Act
  const run = await parent.run();

  // Assert
  assert.equal(
    run.stdout,
    `NODE_V8_COVERAGE=${folder.path}\nNODE_V8_COVERAGE=mine\n`,
    run.stderr,
  );
});

test('a variable whose name is no shell name, such as INPUT_REPO-TOKEN, reaches the program only when /bin/sh passes such a name on', async () => {
  // Arrange: dash drops the name, and bash, zsh and busybox ash pass it on.
  // Whether the package carries it or refuses it is an open decision, because
  // such a name can hold a secret, and a carried value is in the process list.
  const env = { 'INPUT_REPO-TOKEN': 'mine' };
  const shell = spawnSync('/bin/sh', ['-c', 'exec /usr/bin/env'], {
    env,
    encoding: 'utf8',
  });
  const passed = shell.stdout
    .split('\n')
    .filter((line) => line.startsWith('INPUT_REPO-TOKEN='));

  // Act
  const run = await new Command('/usr/bin/env', [], {
    clock: globalThis,
    env,
  }).run();

  // Assert
  assert.deepEqual(run.stdout.split('\n').filter(Boolean), passed);
});

void test.each(
  [
    { given: 'an empty name', name: '', says: 'env[""] has no name' },
    {
      given: 'a name that holds "="',
      name: 'TOKEN=secret=',
      says: 'env["TOKEN=…"] has a name that holds "=", which ends the name of a variable',
    },
  ],
  ({ given, name, says }) =>
    test(`a variable with ${given} rejects a run and a start before a process starts, and the error prints no value`, async () => {
      // Arrange
      const command = new Command('/usr/bin/env', [], {
        clock: globalThis,
        env: { [name]: 'secret' },
        name: 'the uploader',
      });
      using spawns = new Spawns();

      // Act
      const errors = await spawns.run(() =>
        Promise.all(
          [command.run(), command.start()].map((starting) =>
            starting.then(
              () => assert.fail('the process started'),
              (error: unknown) => error,
            ),
          ),
        ),
      );

      // Assert
      const seen = errors.map((error) => {
        assert.ok(error instanceof SpawnRefusedError);
        const code: unknown = Reflect.get(Object(error.cause), 'code');
        return {
          message: error.message,
          code,
          printsSecret: inspect(error).includes('secret'),
        };
      });
      const expected = {
        message: `the uploader could not start: ${says}`,
        code: 'ERR_INVALID_ARG_VALUE',
        printsSecret: false,
      };
      assert.deepEqual(
        { seen, spawned: spawns.processes.length },
        { seen: [expected, expected], spawned: 0 },
      );
    }),
);

/** A folder whose name holds `=`, with the program `env` in it. */
async function envInAFolderWithEquals() {
  const folder = await new TemporaryFiles().directory('process-');
  await mkdir(join(folder.path, 'a=b'));
  const path = join(folder.path, 'a=b', 'env');
  await symlink(await programPath('env'), path);
  return { path, [Symbol.asyncDispose]: () => folder[Symbol.asyncDispose]() };
}

test('a program whose path holds "=" starts with its arguments and the environment of the caller', async () => {
  // Arrange: env prints its environment, with the variable of its argument.
  await using program = await envInAFolderWithEquals();

  // Act
  const run = await new Command(program.path, ['ARGUMENT=2'], {
    clock: globalThis,
    env: { GIVEN: '1' },
  }).run();

  // Assert
  assert.equal(run.stdout, 'GIVEN=1\nARGUMENT=2\n', run.stderr);
});

test('a program whose path holds "=" rejects with a SpawnRefusedError that says why, when no PATH has the program nice', async () => {
  // Arrange: the parent has no PATH, and neither has the program.
  await using program = await envInAFolderWithEquals();
  const parent = new Command(
    process.execPath,
    moduleArgs(
      `import { Command } from ${JSON.stringify(index)};
       await new Command(${JSON.stringify(program.path)}, [], { clock: globalThis, env: {}, name: 'the uploader' }).run()
         .catch((error) => console.log(error.name, error.message));`,
    ),
    { clock: globalThis, env: {} },
  );

  // Act
  const run = await parent.run();

  // Assert
  assert.equal(
    run.stdout,
    'SpawnRefusedError the uploader could not start: the path of the file holds "=", and only the program nice can start it, which is not on the PATH\n',
    run.stderr,
  );
});

test('a nice in a folder whose name holds "=" hides no other nice from a program whose path holds "="', async () => {
  // Arrange: the PATH of the parent has only the nice that env cannot start.
  await using program = await envInAFolderWithEquals();
  const folder = dirname(program.path);
  const nice = await programPath('nice');
  await symlink(nice, join(folder, 'nice'));
  const env = { PATH: dirname(nice) };
  const parent = new Command(
    process.execPath,
    moduleArgs(
      `import { Command } from ${JSON.stringify(index)};
       const run = await new Command(${JSON.stringify(program.path)}, [], { clock: globalThis, env: ${JSON.stringify(env)} }).run();
       process.stdout.write(run.stdout);`,
    ),
    { clock: globalThis, env: { PATH: folder } },
  );

  // Act
  const run = await parent.run();

  // Assert
  assert.equal(run.stdout, `PATH=${env.PATH}\n`, run.stderr);
});

/** The signals whose default action ends a process, on Linux or on macOS. */
const ENDS_BY_DEFAULT: readonly NodeJS.Signals[] = [
  'SIGHUP',
  'SIGINT',
  'SIGQUIT',
  'SIGILL',
  'SIGTRAP',
  'SIGABRT',
  'SIGBUS',
  'SIGFPE',
  'SIGUSR1',
  'SIGSEGV',
  'SIGUSR2',
  'SIGPIPE',
  'SIGALRM',
  'SIGTERM',
  'SIGSTKFLT',
  'SIGXCPU',
  'SIGXFSZ',
  'SIGVTALRM',
  'SIGPROF',
  'SIGIO',
  'SIGPWR',
  'SIGSYS',
];

/** Each signal, and the code that sends it to the group of `started`. */
const SENT = [
  ...ENDS_BY_DEFAULT.filter((name) => name in constants.signals).map(
    (name) => [name, `started.signal('${name}', { to: 'group' })`] as const,
  ),
  // Only Linux has real-time signals, and Node.js knows them only by number.
  ...(process.platform === 'linux'
    ? ([
        ['SIGRTMIN', 'process.kill(-started.pid, 34)'],
        ['SIGRTMAX', 'process.kill(-started.pid, 64)'],
      ] as const)
    : []),
];

/**
 * A Perl program that prints 'up', prints 'handled' at the signal that its
 * argument names, and runs on. Perl, because Node.js cannot safely run a
 * handler at a SIGSEGV, a SIGBUS, a SIGFPE or a SIGILL.
 */
const HANDLES_A_SIGNAL = String.raw`
$| = 1; ($name) = $ARGV[0] =~ /^SIG(.+)/;
$SIG{$name} = sub { print "handled\n" };
print "up\n"; sleep 1000 while 1;`;

/**
 * A Perl program that prints 'up', runs on for a second after a SIGTERM, and
 * then writes to the file that its argument names.
 */
const ENDS_LATE = String.raw`
$| = 1; $SIG{TERM} = sub {
  select undef, undef, undef, 1;
  open my $f, '>', $ARGV[0]; print $f 'ended by itself at priority ', getpriority 0, 0; close $f; exit;
};
print "up\n"; sleep 1000 while 1;`;

test('a sleep and a nice on the PATH of the caller do not run when this program has its own: the program starts from a path with "=", and gets its grace when its parent is killed', async (t) => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('process-');
  const ran = join(folder.path, 'ran');
  const ended = join(folder.path, 'ended');
  for (const name of ['sleep', 'nice'])
    await writeFile(
      join(folder.path, name),
      `#!${perl}\nopen my $f, '>>', '${ran}'; print $f '${name} ';\n`,
      { mode: 0o755 },
    );
  await mkdir(join(folder.path, 'a=b'));
  const program = join(folder.path, 'a=b', 'perl');
  await symlink(perl, program);
  await using parent = await new Command(
    process.execPath,
    moduleArgs(
      `import { Command } from ${JSON.stringify(index)};
       const started = await new Command(${JSON.stringify(program)}, ['-e', ${JSON.stringify(ENDS_LATE)}, ${JSON.stringify(ended)}], { clock: globalThis, env: { PATH: ${JSON.stringify(folder.path)} } }).start({ ready: { line: 'up' } });
       console.log(started.pid);`,
    ),
    {
      clock: globalThis,
      env: { PATH: process.env['PATH'] },
      name: 'the parent',
    },
  ).start({ ready: { line: /^\d+$/ }, signal: t.signal });
  using processes = new Processes([Number(parent.readyLine)]);

  // Act
  parent.signal('SIGKILL');
  await parent.ended;
  await processes.gone(t.signal);

  // Assert
  assert.deepEqual(
    [await writtenSoFar(ended), await writtenSoFar(ran)],
    [`ended by itself at priority ${getPriority()}`, ''],
  );
});

/**
 * Each command that the script of the keeper runs, `command` itself, and `[`,
 * which it must not run: bash 3.2 cannot unset a function of that name.
 */
const RUN_BY_THE_KEEPER = [
  '[',
  'command',
  'echo',
  'exec',
  'exit',
  'kill',
  'read',
  'shift',
  'trap',
  'unset',
];

/**
 * An environment with a function of bash, as `export -f` writes it, for each
 * command that the keeper runs. bash as `/bin/sh` defines them; dash, zsh and
 * busybox ash do not.
 */
const functions = (body: string): Record<string, string> =>
  Object.fromEntries(
    RUN_BY_THE_KEEPER.map((name) => [
      `BASH_FUNC_${name}%%`,
      `() {  ${body}\n}`,
    ]),
  );

test('a function that the caller exports for a command of the keeper does not run: the program starts, and ends when its parent is killed', async (t) => {
  // Arrange: the parent has no PATH, so its keeper waits no grace.
  await using folder = await new TemporaryFiles().directory('process-');
  const ran = join(folder.path, 'ran');
  const env = functions(`printf x >> '${ran}'`);
  await using parent = await new Command(
    process.execPath,
    moduleArgs(
      `import { Command } from ${JSON.stringify(index)};
       const started = await new Command(${JSON.stringify(perl)}, ['-e', ${JSON.stringify(HANDLES_A_SIGNAL)}, 'SIGUSR1'], { clock: globalThis, env: ${JSON.stringify(env)} }).start({ ready: { line: 'up' } });
       console.log(started.pid);`,
    ),
    { clock: globalThis, env: {}, name: 'the parent' },
  ).start({ ready: { line: /^\d+$/ }, signal: t.signal });
  using processes = new Processes([Number(parent.readyLine)]);

  // Act
  parent.signal('SIGKILL');
  await parent.ended;
  const gone = await processes.gone(t.signal);

  // Assert
  assert.deepEqual([gone, await writtenSoFar(ran)], [true, '']);
});

test('the program gets each function that the caller exports for a command of the keeper, as /bin/sh passes it', async () => {
  // Arrange: bash writes the text of a function anew, and dash drops its name.
  const env = functions(':');
  const lines = (output: string) =>
    output
      .split('\n')
      .filter((line) => line.startsWith('BASH_FUNC_'))
      .toSorted();
  const shell = spawnSync('/bin/sh', ['-c', 'exec /usr/bin/env'], {
    env,
    encoding: 'utf8',
  });

  // Act
  const run = await new Command('/usr/bin/env', [], {
    clock: globalThis,
    env,
  }).run();

  // Assert
  assert.deepEqual(lines(run.stdout), lines(shell.stdout));
});

void test.each(SENT, ([name, send]) =>
  test(`a started process that handles a ${name} to its group still ends when its parent is killed with SIGKILL`, async (t) => {
    // Arrange: the parent has no PATH, so its keeper waits no grace.
    await using parent = await new Command(
      process.execPath,
      moduleArgs(
        `import { Command } from ${JSON.stringify(index)};
         const started = await new Command(${JSON.stringify(perl)}, ['-e', ${JSON.stringify(HANDLES_A_SIGNAL)}, '${name}'], { clock: globalThis, env: {} }).start({ ready: { line: 'up' } });
         ${send};
         for await (const line of started.lines())
           if (line === 'handled') console.log(started.pid);`,
      ),
      { clock: globalThis, env: {}, name: 'the parent' },
    ).start({ ready: { line: /^\d+$/ }, signal: t.signal });
    using processes = new Processes([Number(parent.readyLine)]);

    // Act
    parent.signal('SIGKILL');
    await parent.ended;

    // Assert
    assert.equal(await processes.gone(t.signal), true);
  }),
);

test('a stop after a signal to the group that the program handled leaves no process in the group: its watcher ends too, with no SIGKILL', async (t) => {
  // Arrange: the clock stands still, so the grace before a SIGKILL never passes.
  const started = await new Command(perl, ['-e', HANDLES_A_SIGNAL, 'SIGUSR1'], {
    clock: createClock(),
    env: {},
  }).start({ ready: { line: 'up' }, signal: t.signal });
  try {
    started.signal('SIGUSR1', { to: 'group' });
    for await (const line of started.lines()) if (line === 'handled') break;

    // Act
    const end = await started.stop();

    // Assert
    assert.deepEqual(
      { end, left: groupExists(started.pid) },
      { end: { signal: 'SIGTERM' }, left: false },
    );
  } finally {
    killGroup(started.pid);
  }
});

interface Listed {
  readonly pid: number;
  readonly parent: number;
  readonly group: number;
  readonly state: string;
  readonly command: string;
}

/** Every process that `ps` shows. */
const listed = (): Listed[] =>
  execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,command='], {
    encoding: 'utf8',
  })
    .trimEnd()
    .split('\n')
    .map((line) => {
      const [pid, parent, group, state = '', ...command] = line
        .trim()
        .split(/\s+/);
      return {
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        state,
        command: command.join(' '),
      };
    });

/** The processes whose command line holds `marker`. */
const holding = (marker: string): number[] =>
  listed()
    .filter(({ command }) => command.includes(marker))
    .map(({ pid }) => pid);

/**
 * Lets a frozen process, or a group with a negative `pid`, run for a small part
 * of a millisecond, and freezes it again. A SIGSTOP right after the SIGCONT
 * leaves it no time at all.
 */
function step(pid: number): void {
  process.kill(pid, 'SIGCONT');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 0.01);
  process.kill(pid, 'SIGSTOP');
}

/**
 * Freezes the watcher of `keeper` when it is forked, while its command line
 * still holds `marker`, and gives its pid. Call it in the tick of the spawn: it
 * blocks this program and lets the group run in steps. Gives undefined when the
 * watcher got a command line of its own between two looks; the group then runs.
 */
function freezeWatcher(keeper: number, marker: string): number | undefined {
  process.kill(-keeper, 'SIGSTOP');
  for (;;) {
    const members = listed().filter(({ group }) => group === keeper);
    // The keeper forks a subshell, and that forks the watcher.
    const watcher = members.find(
      ({ pid, parent }) => pid !== keeper && parent !== keeper,
    );
    if (watcher === undefined) {
      step(-keeper);
      continue;
    }
    if (!watcher.command.includes(marker) || !watcher.state.startsWith('T')) {
      process.kill(-keeper, 'SIGCONT');
      return undefined;
    }
    // The keeper last: once it runs, it reaps the subshell.
    if (members.some(({ pid }) => pid === watcher.parent))
      process.kill(watcher.parent, 'SIGCONT');
    process.kill(keeper, 'SIGCONT');
    return watcher.pid;
  }
}

/**
 * Lets the group of `keeper` run in steps until its leader is `program`, and
 * gives, for each marker, the programs that had it in their command line at a
 * look. Call it in the tick of the spawn: it blocks this program. Gives undefined
 * when no look fell on `/usr/bin/env`, the last exec of the keeper.
 */
function shownOnTheWay(
  keeper: number,
  program: string,
  markers: readonly string[],
): Map<string, Set<string>> | undefined {
  const shown = new Map(markers.map((marker) => [marker, new Set<string>()]));
  let sawEnv = false;
  process.kill(-keeper, 'SIGSTOP');
  for (;;) {
    let leader: string | undefined;
    for (const { pid, command } of listed()) {
      const [file = ''] = command.split(' ');
      if (pid === keeper) leader = file;
      for (const [marker, files] of shown)
        if (command.includes(marker)) files.add(file);
    }
    if (leader === program) break;
    sawEnv ||= leader === '/usr/bin/env';
    step(-keeper);
  }
  process.kill(-keeper, 'SIGCONT');
  return sawEnv ? shown : undefined;
}

test('only the value of a variable that a shell or the linker reads is in the process list during a start, as an argument of /usr/bin/env, and the value of no other variable', async (t) => {
  // Arrange: names that only look like those of a shell, the linker or the keeper.
  const held = `held-${crypto.randomUUID()}`;
  const plain = `plain-${crypto.randomUUID()}`;
  const plainNames = [
    'TOKEN',
    'BASH_TOKEN',
    'EPOCH_TOKEN',
    'KEEPER_0',
    'KEEPER_TOKEN',
    'LD_ACCESS_TOKEN',
    'MALLOC_TOKEN',
    'ZSH_TOKEN',
  ];
  const command = new NodeCommand('setInterval(() => {}, 1000);', {
    clock: globalThis,
    env: {
      ...Object.fromEntries(plainNames.map((name) => [name, plain])),
      OLDPWD: held,
    },
  });
  let shown: Map<string, Set<string>> | undefined;

  // Act
  while (shown === undefined) {
    await using _ = (
      await command.start({
        signal: t.signal,
        admit: ({ pid }) => {
          if (pid !== undefined)
            shown = shownOnTheWay(pid, process.execPath, [held, plain]);
        },
      })
    ).process;
  }

  // Assert
  assert.deepEqual(
    shown,
    new Map([
      [held, new Set(['/usr/bin/env'])],
      [plain, new Set()],
    ]),
  );
});

/** Starts a program that prints 'up' and runs on, with `marker` as its last argument. */
const startsUp = (
  marker: string,
  signal: AbortSignal,
  env: Record<string, string>,
  admit?: (keeper: number) => void,
): Promise<NodeProcess> =>
  new NodeCommand("console.log('up'); setInterval(() => {}, 1000);", {
    clock: globalThis,
    env,
    name: marker,
  }).start({
    ready: { line: 'up' },
    signal,
    admit: ({ pid }) => {
      if (pid !== undefined) admit?.(pid);
    },
  });

/** A start whose watcher is frozen while its command line holds `marker`. */
async function startWithFrozenWatcher(
  signal: AbortSignal,
  env: Record<string, string>,
) {
  for (;;) {
    const marker = `marker-${crypto.randomUUID()}`;
    const spawned = Promise.withResolvers<[number, number | undefined]>();
    const start = startsUp(marker, signal, env, (keeper) => {
      spawned.resolve([keeper, freezeWatcher(keeper, marker)]);
    });
    const [keeper, watcher] = await spawned.promise;
    if (watcher !== undefined) return { keeper, watcher, marker, start };
    await (await start).process.stop();
  }
}

void test.each(
  [
    ['an empty environment', {}],
    ['a function for each command of the keeper', functions(':')],
  ] as const,
  ([given, env]) =>
    test(`a start whose watcher is slow to get its own command line resolves only when the arguments of the program are in one process of the process list, the program, with ${given}`, async (t) => {
      // Arrange
      const { keeper, watcher, marker, start } = await startWithFrozenWatcher(
        t.signal,
        env,
      );
      try {
        // Act
        const found = start.then(() => holding(marker));
        // The time in which another such program is ready is enough for a start that
        // does not wait for its watcher, at each step of the watcher.
        while (holding(marker).includes(watcher)) {
          await using _ = (await startsUp('another', t.signal, env)).process;
          step(watcher);
        }
        process.kill(watcher, 'SIGCONT');

        // Assert
        assert.deepEqual(await found, [keeper]);
      } finally {
        killGroup(keeper);
        await start.catch(() => {});
      }
    }),
);

void test.each(
  [
    ['a stop', 'stop', {}],
    [
      'a stop, with a function for each command of the keeper',
      'stop',
      functions(':'),
    ],
    ['an exit of the program by itself', 'exit', {}],
  ] as const,
  ([name, way, env]) =>
    test(`no process is left in the group after ${name}: its watcher ends too, with no SIGKILL`, async (t) => {
      // Arrange: the clock stands still, so the grace before a SIGKILL never passes.
      const started = await new Command(
        '/bin/sh',
        ['-c', 'unset -f echo read; echo up; read -r _'],
        { clock: createClock(), env },
      ).start({ ready: { line: 'up' }, signal: t.signal });
      try {
        const members = listed().filter(({ group }) => group === started.pid);

        // Act
        if (way === 'exit') started.stdin.end('\n');
        const end = await (way === 'exit' ? started.ended : started.stop());

        // Assert: the members were the program and its watcher.
        const empty = await poll(
          async () => (groupExists(started.pid) ? undefined : true),
          { interval: 5, clock: globalThis, signal: t.signal },
        );
        assert.deepEqual(
          { members: members.length, end, empty },
          {
            members: 2,
            end: way === 'exit' ? { exitCode: 0 } : { signal: 'SIGTERM' },
            empty: true,
          },
        );
      } finally {
        killGroup(started.pid);
      }
    }),
);
