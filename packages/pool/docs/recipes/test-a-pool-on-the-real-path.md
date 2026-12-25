# Recipe: Test a pool on the real path

**Use case.** You change a sizing, or code that uses a pool, and you want a test that fails when callers would see the pool do the wrong thing. A test that gives a sizing the jobs of a model shows what the sizing decides. It does not show that the owner starts, keeps and closes its workers by that decision. So one test runs a real `PoolWorkers` with real workers, and sends real jobs with a `Pool`. Both read their time from the clock that the test gives, so the sizing's windows of two seconds take no real time.

**When to use a model instead.** Each step of the clock waits for the store's threads in real time, so a claim that needs minutes of the clock, such as a sizing that settles, shrinks after two steps or grows again, takes minutes on a busy machine. Prove such a claim on the sizing alone: call its `record` with the ends of the jobs of a model of the work, and read `current` and `kept`, as the .NET thread pool's `HillClimbing.Update` takes only the counts of a window. Keep one test on the real path that shows the owner follows the sizing. The suites `a sizing that keeps learning` in [src/climbing.test.ts](../../src/climbing.test.ts) and `PoolWorkers sizes its workers on a fake clock` in [src/pool-workers.test.ts](../../src/pool-workers.test.ts) are the examples.

**What you need.** `node:test`, a small helper program that the test starts as a real worker, `p-queue` for an engine that the jobs share, `TestClock` of `@zukhruf/testing/clock`, `delay` of `@zukhruf/async`, and a store in a temporary folder.

## The steps

1. Build a real `PoolWorkers` with real workers, and a `Pool`, on a store of the test's own. Give both one `TestClock` that starts at a constant date: `new TestClock(t, Date.UTC(2026, 0, 1))`, so each run of the test is the same (`tests/no-current-date`). The store keeps the dates of its jobs on it, and its threads attach to the clock.
2. Make the worker's `run` wait the job's time on the clock: `await delay(ms, { clock, signal: undefined })`. A job on the clock takes the same time in each run, so the sizing measures exact windows. The wakes of the store travel in real time, so a job needs no move of the clock to reach the owner or its caller.
3. Make the work decide the size. The jobs share an engine of a few units, as helpers share a chip. Compute the time of a job with the jobs that do their own part while others use the engine: with `c` workers, a job takes `max(own + engine, c × engine / units)`.
4. Attach the real work of the helpers to the clock: `await clock.attach({ idle })`, with an `idle()` that waits for each start and each close of a helper in flight. Each step of the clock first waits for it, as it waits for the threads of the store. A warm-up then takes no time on the clock, as the owner measures no job until its workers are ready. Step the clock only after `await workers.ready()`: the threads of the store attach when the owner starts, and a step that finds no timer armed and no target busy rejects with `DeadlockError`.
5. Make the fact that callers see a promise, resolved by the event that makes it true, such as the close of a worker that the owner dropped. Step the clock until it settles: `await clock.until(promise)`. Then wait for the real exit of a worker that the owner closed.
6. Stop the jobs at the end of the test. Step the clock until each caller ends: the last job of each caller waits on the clock.
7. Give the sizing a plain computer: `computer: { availableParallelism: () => 4, availableMemory: () => 2 ** 40 }`. The test then gets the same capacity on each computer that runs it. To show other processes that take the memory, let `availableMemory` return a variable, and change the variable.
8. Run the tests at the same time: `describe(name, { concurrency: true }, ...)`. Each test steps only its own clock and reads only its own computer.
9. Run each claim for each sizing with `test.each` of `@zukhruf/parameterized-test`.

## The program

The jobs share an engine of three units. A fourth worker only waits for a unit, so `HillClimbing` settles at three workers: the step that tries the fourth closes it.

```ts title="real-path.test.ts"
import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test } from 'node:test';
import { parseArgs } from 'node:util';

import PQueue from 'p-queue';

import { delay } from '@zukhruf/async';
import {
  HillClimbing,
  NoEviction,
  Parallel,
  Pool,
  PoolWorkers,
  type Worker,
  WorkerKind,
} from '@zukhruf/pool';
import { Command, Coprocess } from '@zukhruf/process';
import { TestClock } from '@zukhruf/testing/clock';

const job = new WorkerKind<null, null>({
  name: 'job',
  revision: 1,
  policy: 'standard',
  retryLimit: 0,
  expireInSeconds: 60,
});

/**
 * The real work of the helpers: each start and each close in flight. The
 * test attaches it to the clock, so each step of the clock waits for it.
 */
class HelperWork {
  readonly #inFlight = new Set<Promise<void>>();

  track<T>(work: Promise<T>): Promise<T> {
    const done = work.then(
      () => {},
      () => {},
    );
    this.#inFlight.add(done);
    void done.then(() => this.#inFlight.delete(done));
    return work;
  }

  /** Resolves once no work is in flight: true when it had to wait. */
  async idle(): Promise<boolean> {
    if (this.#inFlight.size === 0) return false;
    await Promise.all(this.#inFlight);
    return true;
  }
}

/** The helper runs on real time: only the jobs wait on the test's clock. */
async function startHelper(): Promise<Coprocess> {
  const helper = new Command(
    process.execPath,
    [import.meta.filename, 'helper'],
    { name: 'helper', env: process.env, clock: globalThis },
  );
  return new Coprocess(await helper.start());
}

/** A worker of a real helper process, whose run waits its time on the test's clock. */
class HelperWorker implements Worker<null, null> {
  readonly #work: HelperWork;
  readonly #helper: Promise<Coprocess>;
  readonly #job: () => Promise<void>;
  readonly #closing: () => void;

  constructor(work: HelperWork, job: () => Promise<void>, closing: () => void) {
    this.#work = work;
    this.#helper = work.track(startHelper());
    this.#job = job;
    this.#closing = closing;
  }

  ready(): Promise<unknown> {
    return this.#helper;
  }

  async run(): Promise<null> {
    await this.#job();
    return null;
  }

  async exited(): Promise<unknown> {
    return (await this.#helper).process.exited;
  }

  kill(): void {
    // A helper that did not start has nothing to kill: ready() rejected
    // with its StartError.
    void this.#helper.then(
      (helper) => helper.process.signal('SIGKILL'),
      () => false,
    );
  }

  async close(): Promise<void> {
    this.#closing();
    await this.#work.track(this.#helper.then((helper) => helper.close()));
  }
}

const {
  positionals: [role],
} = parseArgs({ allowPositionals: true });

if (role === 'helper') {
  // A real helper process: it answers each request at once.
  for await (const line of createInterface({ input: process.stdin }))
    process.stdout.write(`${line}\n`);
} else {
  void describe('an owner that learns', { concurrency: true }, () => {
    void test('a HillClimbing owner settles where one more worker stops paying', async (t) => {
      // The owner, the Pool and the store share this clock, so its start can be
      // any date.
      await using clock = new TestClock(t, Date.UTC(2026, 0, 1));
      const work = new HelperWork();
      await using _helpers = await clock.attach({ idle: () => work.idle() });
      await using folder = await mkdtempDisposable(join(tmpdir(), 'pool-'));
      const store = join(folder.path, 'store.sqlite');
      // The jobs share an engine of three units: a fourth worker only waits.
      const engine = new PQueue({ concurrency: 3 });
      const started: HelperWorker[] = [];
      // The owner drops a helper before it closes it.
      const dropped = Promise.withResolvers<void>();
      await using workers = new PoolWorkers({
        kind: job,
        store,
        clock,
        // A computer with four CPUs and memory for many workers.
        size: new HillClimbing({
          memoryPerWorker: 1,
          computer: {
            availableParallelism: () => 4,
            availableMemory: () => 2 ** 40,
          },
        }),
        startup: new Parallel(),
        eviction: new NoEviction(),
        create: () => {
          // Each job waits 50 ms of the clock for a unit of the engine.
          const helper = new HelperWorker(
            work,
            async () => {
              await engine.add(() => delay(50, { clock, signal: undefined }));
            },
            () => dropped.resolve(),
          );
          started.push(helper);
          return helper;
        },
      });
      await using pool = new Pool({ kind: job, store, clock });
      // The store's threads attach to the clock once the owner starts.
      await workers.ready();
      const stop = new AbortController();
      const callers = Promise.all(
        Array.from({ length: 16 }, async () => {
          while (!stop.signal.aborted) await pool.run(null);
        }),
      );
      try {
        // A step that does not pay drops the worker it tried.
        await clock.until(dropped.promise);

        const { starting, idle, lent } = workers.stats;
        assert.deepEqual([started.length, starting + idle + lent], [4, 3]);
        // The owner closes the helper it dropped.
        await started[3]!.exited();
      } finally {
        stop.abort();
        // The last job of each caller waits on the clock.
        await clock.until(callers);
      }
    });
  });
}
```

Output of `node --test real-path.test.ts`:

```
▶ an owner that learns
  ✔ a HillClimbing owner settles where one more worker stops paying (2954.206866ms)
✔ an owner that learns (2954.876307ms)
ℹ tests 1
ℹ suites 1
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3107.12641
```

## What the output shows

- The windows of the sizing, at least 2 seconds each, ran on the test's clock. The test ran for 3 seconds of real time: each job is two synced writes of the store and two wakes, and a step of the sizing needs some hundreds of jobs. Each step of the clock fires the next timer at once, as soon as the store's threads and the helpers are idle.
- The owner started a fourth helper for a step, found that it did not pay, dropped it and closed it. Three helpers stayed.

## Things to know

- **Assert what the step changes, not only what it touches.** A step with one more worker lends one more for a short time also when the worker does not pay. To show that the owner keeps a worker, step the clock 15 seconds after the worker started: `await clock.tick(15_000)`. Then wait for the real exit of each worker that the owner closed, and check that the worker is still alive.
- **Give the clock to the pool, not to the process.** Do not replace the global timers with `t.mock.timers`. Node's mock does not replace `performance.now`, and it changes the time of every test in the process. A `Pool` and a `PoolWorkers` read only the clock that you give ([ADR 0008](../adr/0008-the-pool-measures-and-waits-on-the-clock-that-the-caller-gives.md)).
- **Let the clock give all the time of a job.** A job that also waits for a real answer of its helper takes no time on the clock while the clock waits for that answer, and the time of the clock's other timers when it does not. Attach each answer in flight too, or let the job wait only on the clock.
- **Attach each piece of real work that a step must wait for.** The clock reads no fact of Node.js: it waits only for the attached targets. Work that no target counts can still run while the clock fires its next timer.
- **Prove each test with a mutation.** Break the source on purpose, in the memory of the test process, the way the test says it guards against, and see the test fail. A test that passes while the code is broken proves nothing.
- **Give inputs, not mocks.** The pool takes the clock, the computer and the store as inputs, so a test replaces nothing that the whole process reads. To show other processes that take the memory, let the `availableMemory` of the computer return a variable, and change the variable.
- **The pool tests of this package are examples.** See the suite `PoolWorkers sizes its workers on a fake clock` in [src/pool-workers.test.ts](../../src/pool-workers.test.ts) for the real path, and the suite `a sizing that keeps learning` in [src/climbing.test.ts](../../src/climbing.test.ts) for the claims of a sizing on a model.
