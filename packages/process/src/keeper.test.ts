import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:os';

import { createClock } from '@sinonjs/fake-timers';

import { poll } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import { Command, NodeCommand, type NodeProcess } from './index.ts';
import { KEEPER } from './keeper.ts';
import { moduleArgs } from './testing/node.ts';
import {
  Processes,
  groupExists,
  killGroup,
  programPath,
} from './testing/processes.ts';

const index = import.meta.resolve('./index.ts');
const perl = await programPath('perl');

/** Each name that the text of the keeper assigns, also by `read` and `for`. */
const ASSIGNED = new Set(
  Array.from(
    KEEPER.matchAll(/\b([a-z_]\w*):?=|\b(?:read(?: -\w+)*|for) +([a-z_]\w*)/gi),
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

/** Starts a program that prints 'up' and runs on, with `marker` as its last argument. */
const startsUp = (
  marker: string,
  signal: AbortSignal,
  admit?: (keeper: number) => void,
): Promise<NodeProcess> =>
  new NodeCommand("console.log('up'); setInterval(() => {}, 1000);", {
    clock: globalThis,
    env: {},
    name: marker,
  }).start({
    ready: { line: 'up' },
    signal,
    admit: ({ pid }) => {
      if (pid !== undefined) admit?.(pid);
    },
  });

/** A start whose watcher is frozen while its command line holds `marker`. */
async function startWithFrozenWatcher(signal: AbortSignal) {
  for (;;) {
    const marker = `marker-${crypto.randomUUID()}`;
    const spawned = Promise.withResolvers<[number, number | undefined]>();
    const start = startsUp(marker, signal, (keeper) => {
      spawned.resolve([keeper, freezeWatcher(keeper, marker)]);
    });
    const [keeper, watcher] = await spawned.promise;
    if (watcher !== undefined) return { keeper, watcher, marker, start };
    await (await start).process.stop();
  }
}

test('a start whose watcher is slow to get its own command line resolves only when the arguments of the program are in one process of the process list, the program', async (t) => {
  // Arrange
  const { keeper, watcher, marker, start } = await startWithFrozenWatcher(
    t.signal,
  );
  try {
    // Act
    const found = start.then(() => holding(marker));
    // The time in which another such program is ready is enough for a start that
    // does not wait for its watcher, at each step of the watcher.
    while (holding(marker).includes(watcher)) {
      await using _ = (await startsUp('another', t.signal)).process;
      step(watcher);
    }
    process.kill(watcher, 'SIGCONT');

    // Assert
    assert.deepEqual(await found, [keeper]);
  } finally {
    killGroup(keeper);
    await start.catch(() => {});
  }
});

void test.each(
  [
    ['a stop', 'stop'],
    ['an exit of the program by itself', 'exit'],
  ] as const,
  ([name, way]) =>
    test(`no process is left in the group after ${name}: its watcher ends too, with no SIGKILL`, async (t) => {
      // Arrange: the clock stands still, so the grace before a SIGKILL never passes.
      const started = await new Command(
        '/bin/sh',
        ['-c', 'echo up; read -r _'],
        { clock: createClock(), env: {} },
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
