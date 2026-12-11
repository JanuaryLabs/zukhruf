import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { closeSync, constants, open as openFile, openSync } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { delay } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import { waitFor } from '../async/index.ts';
import { IdleClock, PendingWorkError } from './index.ts';

/** Arms a timer every `ms` on the clock until the signal aborts. */
function ticker(clock: IdleClock, ms: number, signal: AbortSignal): void {
  const tick = () => {
    if (!signal.aborted) clock.setTimeout(tick, ms);
  };
  clock.setTimeout(tick, ms);
}

const noFifo =
  process.platform === 'win32'
    ? 'Windows has no FIFO, and its opens do not block a thread of the pool'
    : false;

test('a 10 s wait on the clock ends at 10 s of monotonic time and of wall time after its start', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, Date.parse('2026-12-11T00:00:00Z'));

  // Act
  await delay(10_000, { clock, signal: t.signal });

  // Assert
  assert.deepEqual(
    {
      monotonic: clock.performance.now(),
      wall: new Date(clock.Date.now()).toISOString(),
    },
    { monotonic: 10_000, wall: '2026-12-11T00:00:10.000Z' },
  );
});

test('the clock moves only to its next timer: a timer that starts a file write is followed by a timer 1 s later, which fires only after the write has ended', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  await using directory = await new TemporaryFiles().directory('idle-clock-');
  let written = false;
  const seen = Promise.withResolvers<{ at: number; written: boolean }>();

  // Act
  clock.setTimeout(() => {
    void writeFile(join(directory.path, 'feed'), Buffer.alloc(4 << 20)).then(
      () => {
        written = true;
      },
    );
  }, 1_000);
  clock.setTimeout(() => {
    seen.resolve({ at: clock.performance.now(), written });
  }, 2_000);

  // Assert
  assert.deepEqual(await seen.promise, { at: 2_000, written: true });
});

test('two timers due at the same instant fire one at a time, in the order they were armed, with an idle check between them', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  await using directory = await new TemporaryFiles().directory('idle-clock-');
  const fired: string[] = [];
  let written = false;
  const second = Promise.withResolvers<{ at: number; written: boolean }>();

  // Act
  clock.setTimeout(() => {
    fired.push('first');
    void writeFile(join(directory.path, 'feed'), Buffer.alloc(4 << 20)).then(
      () => {
        written = true;
      },
    );
  }, 1_000);
  clock.setTimeout(() => {
    fired.push('second');
    second.resolve({ at: clock.performance.now(), written });
  }, 1_000);

  // Assert
  assert.deepEqual(
    { ...(await second.promise), fired },
    { at: 1_000, written: true, fired: ['first', 'second'] },
  );
});

test('an async operation of a type that is not a known wait holds the clock: a 1 ms ticker does not move during any of twenty 4 MB file writes', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  await using directory = await new TemporaryFiles().directory('idle-clock-');
  const stop = new AbortController();
  ticker(clock, 1, stop.signal);
  const moved: number[] = [];

  // Act
  for (let file = 0; file < 20; file++) {
    const before = clock.performance.now();
    await writeFile(join(directory.path, `${file}`), Buffer.alloc(4 << 20));
    moved.push(clock.performance.now() - before);
  }
  // The ticker still moves the clock once the writes are done.
  await delay(10, { clock, signal: t.signal });
  stop.abort();

  // Assert
  assert.deepEqual(moved, Array<number>(20).fill(0));
});

test('an Immediate is work: a timer 1 ms after a timer that starts a chain of a hundred setImmediate turns fires only after the chain has ended', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  let turns = 0;
  const seen = Promise.withResolvers<number>();

  // Act
  clock.setTimeout(() => {
    void (async () => {
      for (let turn = 0; turn < 100; turn++) {
        await setImmediate();
        turns++;
      }
    })();
  }, 1_000);
  clock.setTimeout(() => {
    seen.resolve(turns);
  }, 1_001);

  // Assert
  assert.equal(await seen.promise, 100);
});

test('an Immediate is work: when the signal of a test aborts while its code loops on setImmediate, the diagnostic names the Immediate as what held the clock', async () => {
  // Arrange
  const signal = new AbortController();
  const diagnostics: string[] = [];
  await using _clock = new IdleClock(
    {
      signal: signal.signal,
      diagnostic: (line) => {
        diagnostics.push(line);
      },
    },
    0,
  );
  const stop = new AbortController();
  const loop = (async () => {
    while (!stop.signal.aborted) await setImmediate();
  })();
  try {
    await setImmediate();

    // Act
    signal.abort();

    // Assert
    assert.equal(diagnostics.length, 1);
    assert.match(
      diagnostics[0] ?? '',
      /^IdleClock stopped at 0 ms; held by an operation of type Immediate, pending \d+ ms(; an operation of type Immediate, pending \d+ ms)*$/,
    );
  } finally {
    stop.abort();
    await loop;
  }
});

test('a disposal waits for work that ends a turn after the code that ended it: an Immediate armed just before the disposal does not make it reject, also when a slow turn uses up the 100 ms of the drain', async (t) => {
  // Arrange
  const clock = new IdleClock(t, 0);
  const ran = setImmediate();

  // Act
  const disposed = clock[Symbol.asyncDispose]();
  // A loaded process: this turn blocks the thread for longer than the drain's 100 ms.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  await disposed;

  // Assert
  await ran;
});

test(
  'a file close request is work: a 1 ms ticker does not move while the close of a file handle waits behind a thread pool that other code holds',
  { skip: noFifo },
  async (t) => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('idle-clock-');
    const fifo = join(directory.path, 'fifo');
    await new Command('mkfifo', [fifo], {
      env: process.env,
      clock: globalThis,
    }).run();
    const file = await open(join(directory.path, 'feed'), 'w');
    // Each open of a FIFO for reading holds a thread of libuv's pool until a
    // writer opens it. These opens start before the clock, outside its scope.
    const readers = Array.from({
      length: Number(process.env['UV_THREADPOOL_SIZE'] ?? 4),
    }).map(() => {
      const reader = Promise.withResolvers<number>();
      openFile(fifo, 'r', (error, fd) => {
        if (error === null) reader.resolve(fd);
        else reader.reject(error);
      });
      return reader.promise;
    });
    await using clock = new IdleClock(t, 0);
    const stop = new AbortController();
    ticker(clock, 1, stop.signal);
    // A real timer is a wait: the clock may move only once the close ends.
    const writer = Promise.withResolvers<number>();
    globalThis.setTimeout(() => {
      writer.resolve(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    }, 300);

    try {
      // Act
      const before = clock.performance.now();
      await file.close();
      const moved = clock.performance.now() - before;
      stop.abort();

      // Assert
      assert.equal(moved, 0);
    } finally {
      closeSync(await writer.promise);
      for (const fd of await Promise.all(readers)) closeSync(fd);
    }
  },
);

test('a real timer is a wait, not work: the clock moves while the test polls on real time', async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  let waited = false;
  void delay(5_000, { clock, signal: t.signal }).then(() => {
    waited = true;
  });

  // Act
  await waitFor(
    () => {
      assert.ok(waited);
    },
    { signal: t.signal },
  );

  // Assert
  assert.equal(clock.performance.now(), 5_000);
});

test("setSystemTime jumps the wall time and fires nothing: the monotonic time and an armed timer's due time stay", async (t) => {
  // Arrange
  await using clock = new IdleClock(t, 0);
  const fired = Promise.withResolvers<{ monotonic: number; wall: number }>();
  clock.setTimeout(() => {
    fired.resolve({
      monotonic: clock.performance.now(),
      wall: clock.Date.now(),
    });
  }, 1_000);

  // Act
  clock.setSystemTime(86_400_000);

  // Assert
  assert.deepEqual(await fired.promise, {
    monotonic: 1_000,
    wall: 86_401_000,
  });
});

test('a disposal with work in flight rejects with PendingWorkError, which lists each piece of work in the order it started', async (t) => {
  // Arrange
  const clock = new IdleClock(t, 0);
  const upload = new AsyncResource('Upload', { requireManualDestroy: true });
  const download = new AsyncResource('Download', {
    requireManualDestroy: true,
  });
  try {
    // Act
    const disposed = clock[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(disposed, (error: unknown) => {
      assert.ok(error instanceof PendingWorkError);
      assert.deepEqual(
        error.pending.map(({ kind, type }) => ({ kind, type })),
        [
          { kind: 'operation', type: 'Upload' },
          { kind: 'operation', type: 'Download' },
        ],
      );
      assert.match(
        error.message,
        /^The test ended with 2 pieces of work in flight, so its IdleClock could not move:\n {2}an operation of type Upload, pending \d+ ms\n {2}an operation of type Download, pending \d+ ms$/,
      );
      return true;
    });
  } finally {
    upload.emitDestroy();
    download.emitDestroy();
  }
});

test('a second IdleClock in a context that has an open one throws', async (t) => {
  // Arrange
  await using _clock = new IdleClock(t, 0);

  // Act and Assert
  assert.throws(() => new IdleClock(t, 0), /already has an open IdleClock/);
});

test('a test that times out reports what held its clock', async () => {
  // Arrange
  await using directory = await new TemporaryFiles().directory('idle-clock-');
  const file = join(directory.path, 'hang.test.ts');
  await writeFile(
    file,
    `
    import { AsyncResource } from 'node:async_hooks';
    import { test } from 'node:test';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { IdleClock } from ${JSON.stringify(import.meta.resolve('./index.ts'))};

    test('an upload that never ends', async (t) => {
      const clock = new IdleClock(t, 0);
      new AsyncResource('Upload', { requireManualDestroy: true });
      await sleep(60_000);
    });
    `,
  );

  // Act
  const run = await new Command(
    process.execPath,
    [
      '--test',
      '--test-timeout=1000',
      '--test-force-exit',
      '--test-reporter=tap',
      file,
    ],
    // A runner that NODE_TEST_CONTEXT names a child of a test process skips its files.
    {
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      clock: globalThis,
    },
  ).run();

  // Assert
  assert.match(
    run.stdout,
    /IdleClock stopped at 0 ms; held by an operation of type Upload, pending \d+ ms/,
    run.stdout + run.stderr,
  );
});
