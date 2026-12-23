import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Latch, WaitGroup, delay } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { DeadlockError, PendingWorkError, TestClock } from './index.ts';

/** Work that the test starts and counts, as a library counts its own statements: an attached target. */
class Work {
  readonly #group = new WaitGroup();
  readonly #held = new Latch();
  #inFlight = 0;

  /**
   * Resolves one turn of the event loop after the first idle() call that has
   * work to wait for: a step that does not wait for the work has gone on by
   * then. Work that ends with it ends only after the step held on it.
   */
  held(): Promise<void> {
    return this.#held.wait();
  }

  /** Counts `work` until it settles. */
  start(work: Promise<unknown>): void {
    const token = this.#group.add();
    this.#inFlight++;
    const done = () => {
      this.#inFlight--;
      token[Symbol.dispose]();
    };
    work.then(done, done);
  }

  /** Resolves once no work is in flight: `true` when it had to wait. */
  async idle(): Promise<boolean> {
    if (this.#inFlight === 0) return false;
    setImmediate(() => this.#held.open());
    await this.#group.wait({ signal: undefined });
    return true;
  }
}

/** A test's signal and diagnostic that the test itself aborts and reads. */
function fakeTest() {
  const controller = new AbortController();
  const diagnostics: string[] = [];
  return {
    controller,
    diagnostics,
    test: {
      signal: controller.signal,
      diagnostic: (line: string) => {
        diagnostics.push(line);
      },
    },
  };
}

test('tick(10_000) over a 10 s wait ends the wait at 10 s of monotonic time and of wall time', async (t) => {
  // Arrange
  await using clock = new TestClock(t, Date.parse('2026-12-11T00:00:00Z'));
  const waited = delay(10_000, { clock, signal: t.signal });

  // Act
  await clock.tick(10_000);

  // Assert
  await waited;
  assert.deepEqual(
    {
      monotonic: clock.performance.now(),
      wall: new Date(clock.Date.now()).toISOString(),
    },
    { monotonic: 10_000, wall: '2026-12-11T00:00:10.000Z' },
  );
});

test('tick(ms) fires each due timer at its own time in the order of the due times, fires a timer that a callback arms before the end in the same step, and leaves a later timer armed', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const fired: [string, number][] = [];
  const record = (name: string) => () => {
    fired.push([name, clock.performance.now()]);
  };
  clock.setTimeout(record('300'), 300);
  clock.setTimeout(() => {
    record('100')();
    clock.setTimeout(record('armed at 100'), 50);
  }, 100);
  clock.setTimeout(record('200'), 200);
  clock.setTimeout(record('500'), 500);

  // Act
  await clock.tick(400);

  // Assert
  assert.deepEqual(
    {
      fired,
      now: clock.performance.now(),
      armed: clock.countTimers(),
    },
    {
      fired: [
        ['100', 100],
        ['armed at 100', 150],
        ['200', 200],
        ['300', 300],
      ],
      now: 400,
      armed: 1,
    },
  );
});

test('two timers due at the same instant fire in the order they were armed, and an attached target settles between them', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const work = new Work();
  await using _attached = await clock.attach(work);
  const fired: string[] = [];
  let written = false;
  let seen = false;
  clock.setTimeout(() => {
    fired.push('first');
    work.start(
      work.held().then(() => {
        written = true;
      }),
    );
  }, 1_000);
  clock.setTimeout(() => {
    fired.push('second');
    seen = written;
  }, 1_000);

  // Act
  await clock.tick(1_000);

  // Assert
  assert.deepEqual({ fired, seen }, { fired: ['first', 'second'], seen: true });
});

test('a step waits for an attached target: a target whose idle() waits for its work delays the next timer until the work ended', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const work = new Work();
  await using _attached = await clock.attach(work);
  let done = false;
  let seen = false;
  clock.setTimeout(() => {
    work.start(
      work.held().then(() => {
        done = true;
      }),
    );
  }, 100);
  clock.setTimeout(() => {
    seen = done;
  }, 101);

  // Act
  await clock.tick(200);

  // Assert
  assert.equal(seen, true);
});

test('a settle first waits one real turn: work that a timer callback hands to the next turn is counted before idle() is asked, and the next timer waits for it', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const work = new Work();
  await using _attached = await clock.attach(work);
  let done = false;
  let seen = false;
  clock.setTimeout(() => {
    setImmediate(() => {
      work.start(
        work.held().then(() => {
          done = true;
        }),
      );
    });
  }, 100);
  clock.setTimeout(() => {
    seen = done;
  }, 101);

  // Act
  await clock.tick(200);

  // Assert
  assert.equal(seen, true);
});

test('a target that wakes another one makes the settle repeat until no target had to wait in one pass', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const first = new Work();
  const second = new Work();
  await using _first = await clock.attach(first);
  await using _second = await clock.attach(second);
  let done = false;
  let seen = false;
  clock.setTimeout(() => {
    first.start(
      first.held().then(() => {
        second.start(
          second.held().then(() => {
            done = true;
          }),
        );
      }),
    );
  }, 100);
  clock.setTimeout(() => {
    seen = done;
  }, 101);

  // Act
  await clock.tick(200);

  // Assert
  assert.equal(seen, true);
});

test('a target with no idle() never holds the clock', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  await using _attached = await clock.attach({});

  // Act
  await clock.tick(1_000);

  // Assert
  assert.equal(clock.performance.now(), 1_000);
});

test('a detached target no longer holds the clock', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const stuck = Promise.withResolvers<void>();
  const work = new Work();
  work.start(stuck.promise);
  const attached = await clock.attach(work);
  try {
    await attached[Symbol.asyncDispose]();

    // Act
    await clock.tick(1_000);

    // Assert
    assert.equal(clock.performance.now(), 1_000);
  } finally {
    stuck.resolve();
  }
});

test('next() fires only the earliest timer and resolves true', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const fired: number[] = [];
  clock.setTimeout(() => fired.push(200), 200);
  clock.setTimeout(() => fired.push(100), 100);

  // Act
  const moved = await clock.next();

  // Assert
  assert.deepEqual(
    {
      moved,
      fired,
      now: clock.performance.now(),
      wall: clock.Date.now(),
      armed: clock.countTimers(),
    },
    { moved: true, fired: [100], now: 100, wall: 100, armed: 1 },
  );
});

test('next() with no timer armed resolves false and moves nothing', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 5_000);

  // Act
  const moved = await clock.next();

  // Assert
  assert.deepEqual(
    { moved, now: clock.performance.now(), wall: clock.Date.now() },
    { moved: false, now: 0, wall: 5_000 },
  );
});

test('next() settles after its timer: work that the timer starts in a target has ended when it resolves', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const work = new Work();
  await using _attached = await clock.attach(work);
  let done = false;
  clock.setTimeout(() => {
    work.start(
      work.held().then(() => {
        done = true;
      }),
    );
  }, 100);

  // Act
  await clock.next();

  // Assert
  assert.equal(done, true);
});

test('until(promise) fires timers in order until a promise that the third timer resolves settles, resolves with its value, and the fourth timer stays armed', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const feed = Promise.withResolvers<string>();
  const fired: number[] = [];
  for (const at of [100, 200, 400]) clock.setTimeout(() => fired.push(at), at);
  clock.setTimeout(() => {
    fired.push(300);
    feed.resolve('feed');
  }, 300);

  // Act
  const value = await clock.until(feed.promise);

  // Assert
  assert.deepEqual(
    {
      value,
      fired,
      now: clock.performance.now(),
      armed: clock.countTimers(),
    },
    { value: 'feed', fired: [100, 200, 300], now: 300, armed: 1 },
  );
});

test("until(promise) rejects with the promise's reason", async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const feed = Promise.withResolvers<string>();
  clock.setTimeout(() => {
    feed.reject(new Error('The feed failed'));
  }, 100);

  // Act
  const until = clock.until(feed.promise);

  // Assert
  await assert.rejects(until, { message: 'The feed failed' });
});

test('until(promise) rejects at once with DeadlockError, which counts the fired timers, when the promise is still pending after a settle and no timer is armed', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  clock.setTimeout(() => {}, 100);
  clock.setTimeout(() => {}, 200);

  // Act
  const until = clock.until(new Promise(() => {}));

  // Assert
  await assert.rejects(until, (error: unknown) => {
    assert.ok(error instanceof DeadlockError);
    assert.equal(error.fired, 2);
    assert.equal(
      error.message,
      'until() fired 2 timers; its promise is still pending, no timer is armed and each attached target is idle. Attach the work that settles it, or await that work before the step.',
    );
    return true;
  });
});

test('until(promise) resolves, not rejects, when an attached target settles the promise during its idle() wait and no timer is armed', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const feed = Promise.withResolvers<string>();
  const work = new Work();
  work.start(
    work.held().then(() => {
      feed.resolve('feed');
    }),
  );
  await using _attached = await clock.attach(work);

  // Act
  const value = await clock.until(feed.promise);

  // Assert
  assert.equal(value, 'feed');
});

test("until(promise) rejects with the reason of the test's signal when it aborts during the step", async () => {
  // Arrange
  const { controller, test: context } = fakeTest();
  await using clock = new TestClock(context, 0);
  const stuck = Promise.withResolvers<void>();
  const work = new Work();
  work.start(stuck.promise);
  await using _attached = await clock.attach(work);
  try {
    const until = clock.until(new Promise(() => {}));

    // Act
    controller.abort(new Error('The test timed out'));

    // Assert
    await assert.rejects(until, { message: 'The test timed out' });
  } finally {
    stuck.resolve();
  }
});

test('a step that starts while another one runs rejects with an Error that names both', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const stuck = Promise.withResolvers<void>();
  const work = new Work();
  work.start(stuck.promise);
  await using _attached = await clock.attach(work);
  const ticking = clock.tick(1_000);

  // Act
  const next = clock.next();

  // Assert
  try {
    await assert.rejects(next, {
      message: 'TestClock: next() started while tick(1000) is in progress',
    });
  } finally {
    stuck.resolve();
    await ticking;
  }
});

test('a step after a step that ended runs', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  await clock.tick(100);

  // Act
  await clock.tick(100);

  // Assert
  assert.equal(clock.performance.now(), 200);
});

void test.each(
  [
    { ms: 0, at: 1 },
    { ms: 0.4, at: 1 },
    { ms: 1.2, at: 2 },
    { ms: Number.NaN, at: 1 },
  ],
  ({ ms, at }) =>
    test(`a wait of ${ms} ms fires at ${at} ms, as a wait shorter than 1 ms lasts 1 ms and a fraction rounds up`, async (t) => {
      // Arrange
      await using clock = new TestClock(t, 0);
      let firedAt = -1;
      clock.setTimeout(() => {
        firedAt = clock.performance.now();
      }, ms);

      // Act
      await clock.next();

      // Assert
      assert.equal(firedAt, at);
    }),
);

test('a callback that arms a 0 ms timer again does not make tick loop: it fires once for each millisecond', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  let fired = 0;
  const again = () => {
    fired++;
    clock.setTimeout(again, 0);
  };
  clock.setTimeout(again, 0);

  // Act
  await clock.tick(10);

  // Assert
  assert.equal(fired, 10);
});

test('clearTimeout disarms a timer of the clock and ignores any other value', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const fired: string[] = [];
  const cleared = clock.setTimeout(() => fired.push('cleared'), 100);
  clock.setTimeout(() => fired.push('kept'), 200);

  // Act
  clock.clearTimeout(cleared);
  clock.clearTimeout({});
  clock.clearTimeout(undefined);
  await clock.tick(300);

  // Assert
  assert.deepEqual(fired, ['kept']);
});

test('a callback that throws rejects the step with its error, the clock stays at that timer, the other timers stay armed, and the next step runs', async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  clock.setTimeout(() => {
    throw new Error('The callback failed');
  }, 100);
  clock.setTimeout(() => {}, 200);

  // Act
  const ticking = clock.tick(500);

  // Assert
  await assert.rejects(ticking, { message: 'The callback failed' });
  const after = { now: clock.performance.now(), armed: clock.countTimers() };
  await clock.tick(100);
  assert.deepEqual(
    {
      after,
      next: { now: clock.performance.now(), armed: clock.countTimers() },
    },
    { after: { now: 100, armed: 1 }, next: { now: 200, armed: 0 } },
  );
});

test("setSystemTime settles first, jumps the wall time and fires nothing: the monotonic time and an armed timer's due time stay", async (t) => {
  // Arrange
  await using clock = new TestClock(t, 0);
  const work = new Work();
  await using _attached = await clock.attach(work);
  const fired: { monotonic: number; wall: number }[] = [];
  clock.setTimeout(() => {
    fired.push({
      monotonic: clock.performance.now(),
      wall: clock.Date.now(),
    });
  }, 1_000);
  await clock.tick(500);
  let done = false;
  work.start(
    work.held().then(() => {
      done = true;
    }),
  );

  // Act
  await clock.setSystemTime(86_400_000);
  const after = {
    done,
    fired: fired.length,
    monotonic: clock.performance.now(),
    wall: clock.Date.now(),
  };
  await clock.tick(500);

  // Assert
  assert.deepEqual(
    { after, fired },
    {
      after: { done: true, fired: 0, monotonic: 500, wall: 86_400_000 },
      fired: [{ monotonic: 1_000, wall: 86_400_500 }],
    },
  );
});

test('a disposal drops the armed timers: they never fire', async (t) => {
  // Arrange
  const clock = new TestClock(t, 0);
  let fired = false;
  clock.setTimeout(() => {
    fired = true;
  }, 100);

  // Act
  await clock[Symbol.asyncDispose]();

  // Assert
  assert.deepEqual(
    { fired, armed: clock.countTimers() },
    { fired: false, armed: 0 },
  );
});

test('a disposal with a target that does not become idle within 100 ms rejects with PendingWorkError, which names the target by its place in the order of attach calls', async (t) => {
  // Arrange
  const clock = new TestClock(t, 0);
  await using _withoutIdle = await clock.attach({});
  await using _quiet = await clock.attach(new Work());
  const stuck = Promise.withResolvers<void>();
  const work = new Work();
  work.start(stuck.promise);
  let asked = Number.NaN;
  await using _stuck = await clock.attach({
    idle: () => {
      asked = performance.now();
      return work.idle();
    },
  });
  try {
    // Act
    const began = performance.now();
    const disposed = clock[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(disposed, (error: unknown) => {
      assert.ok(error instanceof PendingWorkError);
      assert.deepEqual(
        error.pending.map(({ pendingMs: _, ...work }) => work),
        [{ kind: 'target', index: 2 }],
      );
      // The 100 ms begin with the disposal, and the target is asked a turn of
      // the event loop later, which takes its time on a busy machine.
      const before = asked - began;
      assert.ok(
        error.pending.every(({ pendingMs }) => before + pendingMs >= 99),
        `${error.message}, asked after ${before} ms`,
      );
      assert.match(
        error.message,
        /^The test ended with 1 piece of work that held its TestClock:\n {2}attached target 2, pending \d+ ms$/,
      );
      return true;
    });
  } finally {
    stuck.resolve();
  }
});

test('a disposal waits up to 100 ms for a target that becomes idle, and resolves', async (t) => {
  // Arrange
  const clock = new TestClock(t, 0);
  const work = new Work();
  let done = false;
  work.start(
    work.held().then(() => {
      done = true;
    }),
  );
  await using _attached = await clock.attach(work);

  // Act
  const disposed = clock[Symbol.asyncDispose]();

  // Assert
  await disposed;
  assert.equal(done, true);
});

test('a disposal during a step that the test did not await rejects with PendingWorkError, which names the step and the target that held it', async (t) => {
  // Arrange
  const clock = new TestClock(t, 0);
  const stuck = Promise.withResolvers<void>();
  const work = new Work();
  work.start(stuck.promise);
  await using _attached = await clock.attach(work);
  const ticking = clock.tick(1_000);
  try {
    // Act
    const disposed = clock[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(disposed, (error: unknown) => {
      assert.ok(error instanceof PendingWorkError);
      assert.deepEqual(
        error.pending.map(({ pendingMs: _, ...work }) => work),
        [
          { kind: 'target', index: 0 },
          { kind: 'step', step: 'tick' },
        ],
      );
      assert.match(
        error.message,
        /^The test ended with 2 pieces of work that held its TestClock:\n {2}attached target 0, pending \d+ ms\n {2}the step tick\(\), pending \d+ ms$/,
      );
      return true;
    });
    await assert.rejects(ticking, { message: 'The TestClock was disposed' });
  } finally {
    stuck.resolve();
  }
});

test('a step after the disposal rejects at once', async (t) => {
  // Arrange
  const clock = new TestClock(t, 0);
  await clock[Symbol.asyncDispose]();

  // Act
  const ticking = clock.tick(100);

  // Assert
  await assert.rejects(ticking, { message: 'The TestClock was disposed' });
});

test("when the test's signal aborts during a step, the step rejects with its reason, and the diagnostic names the step, the target that held it and the next timer", async () => {
  // Arrange
  const { controller, diagnostics, test: context } = fakeTest();
  await using clock = new TestClock(context, 0);
  const stuck = Promise.withResolvers<void>();
  const work = new Work();
  await using _quiet = await clock.attach(new Work());
  await using _attached = await clock.attach(work);
  clock.setTimeout(() => {
    work.start(stuck.promise);
  }, 1_000);
  clock.setTimeout(() => {}, 62_000);
  const ticking = clock.tick(60_000);
  try {
    // A step that ends without a hold on the work goes on to the assertions.
    await Promise.race([work.held(), ticking]);

    // Act
    controller.abort(new Error('The test timed out'));

    // Assert
    await assert.rejects(ticking, { message: 'The test timed out' });
    assert.equal(diagnostics.length, 1);
    assert.match(
      diagnostics.join('\n'),
      /^TestClock stopped at 1000 ms during tick\(60000\): attached target 1 had not settled for \d+ ms; 1 timer armed, the next at 62000 ms$/,
    );
  } finally {
    stuck.resolve();
  }
});

test("when the test's signal aborts with no step in progress, the diagnostic says so and counts the armed timers, and a later step rejects at once with the signal's reason", async () => {
  // Arrange
  const { controller, diagnostics, test: context } = fakeTest();
  await using clock = new TestClock(context, 0);
  clock.setTimeout(() => {}, 300_000);
  clock.setTimeout(() => {}, 400_000);
  await clock.tick(2_000);

  // Act
  controller.abort(new Error('The test timed out'));

  // Assert
  assert.deepEqual(diagnostics, [
    'TestClock stopped at 2000 ms with no step in progress; 2 timers armed, the next at 300000 ms',
  ]);
  await assert.rejects(clock.next(), { message: 'The test timed out' });
});

test('a test that times out during a step reports the step and the target that held its clock', async () => {
  // Arrange
  await using directory = await new TemporaryFiles().directory('test-clock-');
  const file = join(directory.path, 'hang.test.ts');
  await writeFile(
    file,
    `
    import { test } from 'node:test';
    import { TestClock } from ${JSON.stringify(import.meta.resolve('./index.ts'))};

    test('an upload that never ends', async (t) => {
      const clock = new TestClock(t, 0);
      await clock.attach({ idle: () => new Promise(() => {}) });
      await clock.tick(60_000);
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
    /TestClock stopped at 0 ms during tick\(60000\): attached target 0 had not settled for \d+ ms; no timer armed/,
    run.stdout + run.stderr,
  );
});
