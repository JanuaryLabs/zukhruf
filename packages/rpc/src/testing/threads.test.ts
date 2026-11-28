import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { report, startThread } from './threads.ts';

/** Blocks this thread for `ms`, as a loaded machine deschedules it. */
function blockFor(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

describe('report', () => {
  test('gives each message that a thread posted before it exited, in order, also when they arrive with its exit', async (t) => {
    // Arrange: the thread posts two messages and exits while this thread is busy, so they arrive with its exit,
    // and this thread hears them before it asks for a report.
    await using thread = startThread(
      'parentPort.postMessage({ first: 1 }); parentPort.postMessage({ second: 2 });',
    );
    blockFor(1000);
    await setImmediate();

    // Act
    const first = await report(thread, t.signal);
    const second = await report(thread, t.signal);

    // Assert
    assert.deepEqual([first, second], [{ first: 1 }, { second: 2 }]);
  });

  test('rejects when the thread exited before it reported', async (t) => {
    // Arrange
    await using thread = startThread('');

    // Act
    const reported = report(thread, t.signal);

    // Assert
    await assert.rejects(reported, {
      message: 'The thread exited before it reported.',
    });
  });
});
