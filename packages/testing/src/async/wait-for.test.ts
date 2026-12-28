import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type SuiteContext,
  type TestContext,
  getTestContext,
  test,
} from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import { childEnvironment } from '../testing/child-process.ts';
import { waitFor } from './index.ts';

const timeoutsOfTest = new WeakMap<SuiteContext | TestContext, Set<number>>();
const ownerOfTimeout = new Map<number, Set<number>>();
createHook({
  init(asyncId, type) {
    if (type !== 'Timeout') return;
    const t = getTestContext();
    if (!t) return;
    const timeouts = timeoutsOfTest.get(t) ?? new Set<number>();
    timeoutsOfTest.set(t, timeouts);
    timeouts.add(asyncId);
    ownerOfTimeout.set(asyncId, timeouts);
  },
  destroy(asyncId) {
    ownerOfTimeout.get(asyncId)?.delete(asyncId);
    ownerOfTimeout.delete(asyncId);
  },
}).enable();

/**
 * The timers of the host that the code of test `t` arms and that still wait.
 * The process's count would hold the timers of the tests that run beside it
 * (@zukhruf/nx ADR 0026), so a timer belongs to the test that
 * getTestContext() names where it is armed. A timer that fired or was
 * cleared leaves at its destroy, which comes a turn later, so `live()` waits
 * one turn first.
 */
function watchTimeouts(t: TestContext): { live(): Promise<number> } {
  return {
    async live() {
      await nextTurn();
      return timeoutsOfTest.get(t)?.size ?? 0;
    },
  };
}

test('waitFor rejects with the reason of the signal and the last failure of the check as its cause', async (t) => {
  // Arrange: the limit aborts after the third failed check.
  const limit = new AbortController();
  const timeouts = watchTimeouts(t);
  const before = await timeouts.live();
  let calls = 0;
  const check = () => {
    calls += 1;
    if (calls === 3) setImmediate(() => limit.abort());
    throw new Error(`check ${calls} failed`);
  };

  // Act
  const waited = await waitFor(check, {
    signal: limit.signal,
    interval: 5,
  }).catch((error: unknown) => error);

  // Assert
  assert.equal(waited, limit.signal.reason);
  assert.ok(Error.isError(waited));
  assert.deepEqual(waited.cause, new Error('check 3 failed'));
  assert.equal(calls, 3);
  assert.equal(
    await timeouts.live(),
    before,
    'The aborted wait must stop its timer.',
  );
});

test('waitFor resolves with the value of the first check that passes', async (t) => {
  // Arrange: the check fails twice, then passes.
  const limit = new AbortController();
  const timeouts = watchTimeouts(t);
  const before = await timeouts.live();
  let calls = 0;
  const check = async () => {
    calls += 1;
    if (calls < 3) throw new Error(`check ${calls} failed`);
    return `passed on check ${calls}`;
  };

  // Act
  const value = await waitFor(check, { signal: limit.signal, interval: 5 });

  // Assert
  assert.equal(value, 'passed on check 3');
  assert.equal(
    await timeouts.live(),
    before,
    'A wait that passed must leave no timer.',
  );
});

test('waitFor rejects when the signal aborts during a check that never settles', async () => {
  // Arrange: the check never settles, and the limit aborts while it runs.
  const limit = new AbortController();
  const started = new Latch();
  const check = () => {
    started.open();
    return new Promise<never>(() => {});
  };

  // Act
  const waited = waitFor(check, { signal: limit.signal });
  await started.wait();
  limit.abort();

  // Assert
  await assert.rejects(waited, (error) => error === limit.signal.reason);
});

test('the report of a test that its limit cancels shows the last failure of its wait, and a wait that passed or that its caller cancelled adds nothing', async () => {
  // Arrange: each wait fails at first, and only the last one is still waiting when its test ends.
  await using directory = await new TemporaryFiles().directory('wait-for-');
  const file = join(directory.path, 'waits.test.ts');
  await writeFile(
    file,
    `
    import assert from 'node:assert/strict';
    import { test } from 'node:test';
    import { waitFor } from ${JSON.stringify(import.meta.resolve('./index.ts'))};

    test('a wait that passes', async (t) => {
      let calls = 0;
      await waitFor(() => assert.equal(++calls, 2), { signal: t.signal });
    });

    test('a wait that its caller cancels', async (t) => {
      const cancel = new AbortController();
      const waited = waitFor(() => { cancel.abort(); assert.fail('not yet'); }, { signal: cancel.signal });
      await assert.rejects(waited);
    });

    test('a wait that never passes', async (t) => {
      await waitFor(() => assert.equal('still loading', 'ready'), { signal: t.signal });
    });
    `,
  );

  // Act
  const run = await new Command(
    process.execPath,
    ['--test', '--test-timeout=2000', '--test-reporter=spec', file],
    {
      env: { ...childEnvironment(), FORCE_COLOR: undefined, NO_COLOR: '1' },
      clock: globalThis,
    },
  ).run();

  // Assert
  const report = run.stdout + run.stderr;
  assert.match(run.stdout, /^✔ a wait that passes /m, report);
  assert.match(run.stdout, /^✔ a wait that its caller cancels /m, report);
  assert.match(run.stdout, /test timed out after 2000ms/, report);
  assert.equal(run.stdout.match(/waitFor never passed/g)?.length, 1, report);
  assert.match(
    run.stdout,
    /^✖ a wait that never passes .*\nℹ waitFor never passed\. The last failure of its check: AssertionError/m,
    report,
  );
  assert.match(run.stdout, /^\+ 'still loading'\n- 'ready'$/m, report);
  assert.match(run.stdout, /waits\.test\.ts:18:/, report);
});
