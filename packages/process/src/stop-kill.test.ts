import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';

import { poll } from '@zukhruf/async';

import { NodeCommand } from './index.ts';
import { CountedClock } from './testing/counted-clock.ts';
import {
  blockUntil,
  blockUntilExitWaits,
  groupExists,
  killGroup,
} from './testing/processes.ts';

/** A program that ignores SIGTERM, and freezes once it does. The SIGCONT of a stop wakes it. */
const IGNORES_TERM = `
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
  process.kill(process.pid, 'SIGSTOP');`;

/** Blocks this program until a program of IGNORES_TERM ignores SIGTERM. */
const blockUntilTermIsIgnored = (pid: number) => {
  blockUntil(pid, 'it ignores SIGTERM and is frozen', (state) =>
    state.startsWith('T'),
  );
};

test('an admit that throws while the program ignores SIGTERM rejects the start only when SIGKILL has ended the program, and its group empties', async (t) => {
  // Arrange
  const refused = new Error('the coordinator is full');
  const clock = new CountedClock();
  const children: ChildProcess[] = [];
  const groups: number[] = [];
  try {
    // Act
    const settled = new NodeCommand(IGNORES_TERM, {
      clock,
      env: {},
      grace: 3000,
    })
      .start({
        admit: (child) => {
          if (child.pid === undefined) throw new Error('it has no pid');
          children.push(child);
          groups.push(child.pid);
          blockUntilTermIsIgnored(child.pid);
          throw refused;
        },
      })
      .catch((error: unknown) => ({
        error,
        ends: children.map((child) => child.signalCode),
      }));
    await poll(async () => (clock.waits === 1 ? true : undefined), {
      interval: 5,
      clock: globalThis,
      signal: t.signal,
    });
    await clock.tickAsync(3000);

    // Assert
    assert.deepEqual(await settled, { error: refused, ends: ['SIGKILL'] });
    await poll(async () => (groups.some(groupExists) ? undefined : true), {
      interval: 5,
      clock: globalThis,
      signal: t.signal,
    });
  } finally {
    groups.forEach(killGroup);
  }
});

test('stop() of a program that ignores SIGTERM resolves only when exited has settled with the SIGKILL, and its group empties', async (t) => {
  // Arrange
  const clock = new CountedClock();
  const { process: started } = await new NodeCommand(IGNORES_TERM, {
    clock,
    env: {},
    grace: 3000,
  }).start();
  try {
    blockUntilTermIsIgnored(started.pid);
    const settled: unknown[] = [];
    void started.exited.then((end) => settled.push(['exited', end]));

    // Act
    const stopped = started.stop().then((end) => settled.push(['stop', end]));
    await clock.tickAsync(3000);
    await stopped;

    // Assert
    assert.deepEqual(settled, [
      ['exited', { signal: 'SIGKILL' }],
      ['stop', { signal: 'SIGKILL' }],
    ]);
    await poll(async () => (groupExists(started.pid) ? undefined : true), {
      interval: 5,
      clock: globalThis,
      signal: t.signal,
    });
  } finally {
    killGroup(started.pid);
  }
});

test('an admit that throws rejects the start only when this program has seen the exit, also when its event loop was blocked until the grace had passed', async () => {
  // Arrange
  const refused = new Error('the coordinator is full');
  const clock = createClock();
  const children: ChildProcess[] = [];
  const groups: number[] = [];
  try {
    // Act: the microtask runs in the turn of the event loop that begins the
    // stop, so the grace passes before Node.js can find the exit.
    const settled = new NodeCommand('setInterval(() => {}, 1000);', {
      clock,
      env: {},
      grace: 3000,
    })
      .start({
        admit: (child) => {
          const { pid } = child;
          if (pid === undefined) throw new Error('it has no pid');
          children.push(child);
          groups.push(pid);
          queueMicrotask(() => {
            blockUntilExitWaits(pid);
            clock.tick(3000);
          });
          throw refused;
        },
      })
      .catch((error: unknown) => ({
        error,
        ends: children.map((child) => child.signalCode),
        at: clock.now,
      }));

    // Assert
    assert.deepEqual(await settled, {
      error: refused,
      ends: ['SIGTERM'],
      at: 3000,
    });
  } finally {
    groups.forEach(killGroup);
  }
});
