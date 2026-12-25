import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { createClock } from '@sinonjs/fake-timers';

import { poll } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import { Command, NodeCommand, type NodeProcess } from './index.ts';
import { groupExists, killGroup } from './testing/processes.ts';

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
