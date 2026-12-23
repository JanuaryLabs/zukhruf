# TestClock: the API on paper

This page gives the API of `TestClock` of `@zukhruf/testing/clock`, which Ezz approved on 2026-12-11 at about 19:05Z. `TestClock` replaces `IdleClock`. It moves only when its test steps it, and before each move it waits until each attached target is idle. [ADR 0056](../adr/0056-a-test-clock-moves-only-when-its-test-steps-it-and-settles-its-attached-targets-before-each-move.md) gives the reasons. The model is pg-boss's `TestClock` (`node_modules/pg-boss/dist/clock.js`, pg-boss 12.39.0).

## The name

The name is `TestClock`, as in pg-boss, because the semantics are pg-boss's: the test steps time, and attached targets settle first. The members are not pg-boss's. pg-boss's `Clock` has `now()` and `setInterval`. zukhruf's libraries take a `WallClock` of `@zukhruf/async`, with `Date.now()` and `performance.now()` (root [ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md)). A pool store already adapts a `WallClock` to pg-boss's `Clock`, and it forwards `attach` (`packages/pool/src/store.ts` `bossClock()`).

## The API

```ts
// @zukhruf/testing/clock
// WallClock is of @zukhruf/async; TestContext of node:test, as a type only.

class TestClock implements WallClock, AsyncDisposable {
  /**
   * Starts the clock at wall time `now` and monotonic time 0. The test's
   * signal stops the clock, and its diagnostic says what held the clock.
   */
  constructor(test: Pick<TestContext, 'signal' | 'diagnostic'>, now: number);

  /** The wall time: `now`, plus each move, plus each setSystemTime jump. */
  readonly Date: { now(): number };
  /** The monotonic time, from 0. Only tick, next and until move it. */
  readonly performance: { now(): number };

  /**
   * Arms a timer. A wait shorter than 1 ms lasts 1 ms, and a fraction rounds
   * up. The callback runs in the async context that armed the timer.
   */
  setTimeout(callback: () => void, ms: number): object;
  /** Disarms a timer of this clock. Any other value is ignored. */
  clearTimeout(timer: unknown): void;
  /** The number of armed timers. */
  countTimers(): number;

  /**
   * Adds a target that each step settles. `idle()` resolves once the
   * target's own work is done: `true` when it had to wait, `false` when it
   * was already quiet. The returned handle removes the target.
   */
  attach(target: { idle?: () => Promise<boolean> }): Promise<AsyncDisposable>;

  /**
   * Settles, then moves `ms` milliseconds. Fires each timer that is due on
   * the way, at its own time, in the order of the due times, and settles
   * after each one. Then it moves to the end and settles again.
   */
  tick(ms: number): Promise<void>;
  /**
   * Settles, then moves to the earliest armed timer, fires it and settles.
   * Resolves `true`. With no timer armed, it moves nothing and resolves
   * `false`.
   */
  next(): Promise<boolean>;
  /**
   * Settles, then sets the wall time. Fires nothing. The monotonic time and
   * the due times of the armed timers stay.
   */
  setSystemTime(now: number): Promise<void>;
  /**
   * Steps with next() until `promise` settles, and settles with it. Rejects
   * with DeadlockError when the promise is still pending after a settle and
   * no timer is armed. One step: no other step can start meanwhile.
   */
  until<T>(promise: Promise<T>): Promise<T>;

  /**
   * Stops the clock and drops its armed timers. Rejects with
   * PendingWorkError when a target is not idle within 100 ms of real time,
   * or when a step is still in progress.
   */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Work that held the clock when the test ended. */
type PendingWork =
  /** An attached target whose idle() had not resolved. Its index is its place in the order of attach calls, from 0. */
  | {
      readonly kind: 'target';
      readonly index: number;
      readonly pendingMs: number;
    }
  /** A step that the test started and did not await. */
  | {
      readonly kind: 'step';
      readonly step: 'tick' | 'next' | 'until' | 'setSystemTime';
      readonly pendingMs: number;
    };

class PendingWorkError extends Error {
  readonly pending: readonly PendingWork[];
}

/** until() found its promise pending, no timer armed and every attached target idle. */
class DeadlockError extends Error {
  /** The timers that until() fired before it stopped. */
  readonly fired: number;
}
```

`TestClock` is an `AttachableClock`, which moves into `@zukhruf/async` beside `WallClock` (ADR 0056, Consequences):

```ts
// @zukhruf/async
/** pg-boss's AttachableClock (types.d.ts:516-527), without its Postgres side. */
interface AttachableClock extends Clock {
  attach(target: { idle?: () => Promise<boolean> }): Promise<AsyncDisposable>;
}
function isAttachable<C extends object>(
  clock: C,
): clock is C & Pick<AttachableClock, 'attach'>;
```

`@zukhruf/sqlite-notify/thread` deletes its own declaration and export, and imports both from `@zukhruf/async`. The guard is generic over the clock's own type (changed in T2 from `(clock: Clock)`): `@zukhruf/sqlite-queue` passes pg-boss's `Clock`, which has no `performance`, so one guard serves both shapes and the queue keeps no guard of its own. The `attach` that `@zukhruf/sqlite-queue` calls (`src/activity.ts`) passes pg-boss's `{ db, schema, idle }`. `TestClock` reads only `idle`.

## Errors

| Error              | When                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `DeadlockError`    | `until(promise)` found the promise pending after a settle, with no timer armed: no step can settle it.                     |
| `PendingWorkError` | The disposal found an attached target that was not idle within 100 ms of real time, or a step that the test did not await. |

## What each step does

| Step               | Settles first          | Moves                                                                 | Fires                                                    | Settles after                    | Leader                                                                                      |
| ------------------ | ---------------------- | --------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------- |
| `tick(ms)`         | yes                    | the wall time and the monotonic time, by `ms`, through each due timer | each timer due at or before the end, at its own due time | after each timer, and at the end | pg-boss `tick` (`clock.js:88-122`)                                                          |
| `next()`           | yes                    | to the earliest timer                                                 | that one timer                                           | yes                              | sinon `nextAsync` (`fake-timers-src.js:2577-2605`)                                          |
| `until(promise)`   | yes, before each timer | to each earliest timer, until the promise settles                     | one timer at a time                                      | after each timer                 | sinon `nextAsync` in a loop, as `runAllAsync` (`fake-timers-src.js:2607-2653`) loops `next` |
| `setSystemTime(t)` | yes                    | the wall time only                                                    | nothing                                                  | no                               | sinon `setSystemTime`; settle from pg-boss `setTime` (`clock.js:64-87`)                     |

- **Settle** is pg-boss's `#settle` (`clock.js:191-200`): one real `setImmediate`, then `idle()` of each attached target, again and again until no target had to wait in one pass. A target with no `idle` never holds the clock, as in pg-boss.
- **Timers due at the same instant** fire in the order they were armed, with a settle between them (pg-boss `#insert`, `clock.js:173-186`).
- **A callback that throws** rejects the step with that error. The clock stays at that timer's time, and the other armed timers stay armed.
- **A step that starts while another one runs** rejects with an `Error` that names both, as pg-boss's `#enter` throws (`clock.js:123-128`).
- **A step after the disposal or after the abort** rejects at once.

### Why `next()` is in the API

pool and elt need "move to the next timer". pool's `step()` jumped to the next timer with sinon's `nextAsync` when nothing was in flight, and armed a sentinel timer to bound the jump (`packages/pool/src/pool-workers.test.ts` `step()`, deleted in d477a83b). elt's `ran()` calls sinon's `next()` until a run settles (`web-source.test.ts`, `origins.test.ts` and `link-discovery.test.ts` of `@eltjs/source-web-pages`). pg-boss has no `next`, because each of its tests knows the time of each poll. sinon gives it as `next` and `nextAsync`. `next()` resolves `true` or `false`, not the time, because a loop needs to know whether a timer fired. The time is `performance.now()`.

### What `until()` does when nothing can settle its promise

`until(promise)` loops: when the promise has settled, it settles with it; else it calls `next()`. When `next()` resolves `false`, the promise is still pending after a settle, no timer is armed, and every attached target is idle. Then `until` rejects at once with `DeadlockError`. It does not wait for a timer or an attach to come.

The reason is the semantics of the leaders. pg-boss's `tick` and sinon's `nextAsync` and `runAllAsync` never wait for work to appear: with no timer due, they resolve at once (`fake-timers-src.js:2581-2584` and `2619-2630`). The settle is the clock's only wait for work, and it waits only for attached targets. Thus, in that state, no step can settle the promise. Only work that no target counts can, and the test must attach that work (ADR 0056 rule 5). Go's `testing/synctest` fails a test as a deadlock in the same state: every goroutine of the bubble is durably blocked, and no timer is armed. A wait would turn a missing target into a hang until the test's timeout, and the report would name only the timeout.

`until` honours the test's signal, as each step does: an abort rejects it with the signal's reason, and the diagnostic names `until()` and the target that it waited for. It takes no limit of its own. sinon's `runAllAsync` stops after `loopLimit` timers (1000 by default), but a test of a pool runs thousands of timers in one `until`, and the test's timeout is its limit (ADR 0055: the test has no number of its own).

```
DeadlockError: until() fired 14 timers; its promise is still pending, no timer is armed and each attached target is idle. Attach the work that settles it, or await that work before the step.
```

### Why `setTime` of pg-boss is not in the API

pg-boss's `setTime` jumps its one time, forwards or backwards, and makes each timer that the jump passed due at the next tick, as if the process slept. A `WallClock` has two times. The case of root ADR 0004 is a wall jump that leaves the monotonic time alone: that is `setSystemTime`. No consumer moves both times in one jump. `setSystemTime` settles first, as pg-boss's `setTime` does, so work in flight ends on the time it started under.

### Why `countTimers()` is in the API

A test that does not attach the work of a check waits until the code waits on the clock again before it steps: `waitFor(() => assert.equal(clock.countTimers(), n), { signal: t.signal })` (root ADR 0004). sinon has the same member. pool's test calls it 12 times.

## The end of a test

- **The disposal** drops the armed timers: they never fire. Then it settles once more, for at most 100 ms of real time (the drain of ADR 0055). It rejects with `PendingWorkError` when a target has not become idle in that time, or when a step is still in progress. A target that is still attached and idle is no error: pg-boss lets a handle outlive its clock.
- **Create the clock first in the test**, so that `await using` disposes it last, after each host that attached a target.
- **When the test's signal aborts**, as at a timeout, the clock stops. A step in progress rejects with the signal's reason. The clock writes one diagnostic with `t.diagnostic()`, because a timed-out test never runs its disposers:

```
TestClock stopped at 61000 ms during tick(60000): attached target 1 had not settled for 4812 ms; 3 timers armed, the next at 62000 ms
TestClock stopped at 2000 ms with no step in progress; 1 timer armed, the next at 300000 ms
```

```
PendingWorkError: The test ended with 1 piece of work that held its TestClock:
  attached target 1, pending 100 ms
```

## pool's driver, before and after

Before (`packages/pool/src/pool-workers.test.ts`, abridged): a sinon clock with pg-boss's settle added by hand, a 10 ms grid, a sentinel timer, and a check of the process's active handles.

```ts
const clock = attachable(createClock(Date.now()));
await using workers = lendingOn(clock, store, {
  /* … */ create: () =>
    new Working(async () => {
      await delay(20, { clock, signal: undefined });
      ended++;
    }),
});
await drive(clock, [workers], () => ended === 1500, 60_000);

async function driveUntil(clock, promise, limit) {
  let outcome;
  void Promise.allSettled([promise]).then(([settled]) => {
    outcome = settled;
  });
  await drive(clock, [], () => outcome !== undefined, limit);
  if (outcome.status === 'rejected') throw outcome.reason;
  return outcome.value;
}

async function drive(clock, owners, done, limit) {
  const end = clock.now + limit;
  while (!done()) {
    if (clock.now >= end)
      throw new Error(`Not done after ${limit} ms on the clock`);
    await clock.settle();
    if (owners.every((owner) => owner.stats.starting === 0))
      await step(clock, end);
    else await setImmediate();
  }
}

async function step(clock, end) {
  const from = clock.now;
  if (!process.getActiveResourcesInfo().every((type) => OPEN.has(type))) {
    await clock.tickAsync(Math.min(10, end - from));
    return;
  }
  const bound = clock.setTimeout(() => {}, end - from);
  try {
    await clock.nextAsync();
  } finally {
    clock.clearTimeout(bound);
  }
  const moves = Math.max(1, Math.ceil((clock.now - from) / 10));
  await clock.tickAsync(Math.min(from + moves * 10, end) - clock.now);
}

async function runFor(clock, ms) {
  const end = clock.now + ms;
  while (clock.now < end) {
    await clock.settle();
    await step(clock, end);
  }
  await clock.settle();
}
```

After: the store's threads attach as they do today. The test attaches one more target for the work of its own child processes, which it starts and knows: a warm-up, and each line in flight. Thus `drive()` needs no check of `starting`, no grid and no sentinel.

```ts
await using clock = new TestClock(t, Date.UTC(2026, 0, 1));
const created: EchoWorker[] = [];
// The children are processes of the test: their work holds the clock.
await using _children = await clock.attach({ idle: () => quiet(created) });
await using workers = lendingOn(clock, store, {
  /* … */ create: () => {
    const worker = new Working(async () => {
      await delay(20, { clock, signal: undefined });
      ended++;
    });
    created.push(worker);
    return worker;
  },
});
await clock.until(conditions.when(() => ended === 1500));

// driveUntil(clock, ownerResigned, 60_000) becomes:
const owner = await clock.until(ownerResigned);

/** Resolves each `when(holds)` once `holds()` is true; `check()` re-checks them. */
class Conditions {
  when(holds: () => boolean): Promise<void>;
  check(): void;
}

/** Waits for each worker's warm-up, lines in flight and exit: true when it had to wait. */
async function workersIdle(workers: readonly EchoWorker[]): Promise<boolean> {
  const waited = await Promise.all(workers.map((worker) => worker.idle()));
  return waited.includes(true);
}
```

`runFor(clock, ms)` becomes `await clock.tick(ms)`, and `driveUntil(clock, promise, limit)` becomes `await clock.until(promise)`. `attachable()`, `step()`, `OPEN`, `runFor()`, `driveUntil()` and the `owners` argument of `drive()` are deleted. `drive()` goes too, as Ezz's `until()` decision implies (d477a83b): each predicate (`ended === 1500`, `load.drained`) becomes a promise of `Conditions.when(...)`, which the code that changes the value re-checks with `check()`, so every wait is `clock.until(promise)`. `EchoWorker` gets `idle()`, which waits for its warm-up, its lines in flight and its exit, and the test attaches `workersIdle(workers)` as a target. Its 360,000 steps of "an owner with no eviction keeps its idle workers" become one step for each timer.

## elt's crawler counts its requests

Amended on 2026-12-23 (elt f7113d5a, #7981): the crawler shipped an `Activity` class, a copy of `@zukhruf/sqlite-queue`'s, in place of the `Visits` sketch below. The crawls of one read share it. It counts each page request, each `read` of a reader and each `robots.txt` request on its own, and `aside()` takes out the wait of a redirect of `robots.txt` for the delay of its origin. Each crawl run attaches it, as below.

A pass of `@eltjs/sdk-web-crawler` waits on the clock between two requests to one origin, 1 s by default (`origin-records.ts` `defaultDelay`). A step inside the pass must wait for the visit in flight. Thus the crawler counts each visit, from the start of its request to the end of the handling of its response, as pg-boss counts its statements (`activity.js:78`). When its clock is an `AttachableClock`, it attaches its `idle()` for each crawl run, as pg-boss attaches at `start()`. With `globalThis` as its clock it attaches nothing. A sketch of the product code:

```ts
// @eltjs/sdk-web-crawler
import { isAttachable } from '@zukhruf/async';

/** The visits of one crawl run that are in flight. */
class Visits {
  #inFlight = 0;
  #quiet = Promise.withResolvers<void>();

  async run<T>(visit: () => Promise<T>): Promise<T> {
    this.#inFlight++;
    try {
      return await visit();
    } finally {
      if (--this.#inFlight === 0) {
        this.#quiet.resolve();
        this.#quiet = Promise.withResolvers();
      }
    }
  }

  /** Resolves once no visit is in flight: true when it had to wait. */
  async idle(): Promise<boolean> {
    if (this.#inFlight === 0) return false;
    await this.#quiet.promise;
    return true;
  }
}

// In CrawlRun:
async *[Symbol.asyncIterator]() {
  await using _attached = isAttachable(this.#clock)
    ? await this.#clock.attach({ idle: () => this.#visits.idle() })
    : undefined;
  yield* this.#crawl(); // each request and its handling runs in this.#visits.run(…)
}
```

`InstantClock` of `@eltjs/sdk-web-crawler` goes, with its `/test` export. The crawler's tests give a `TestClock` and await `clock.until(crawl)`. A golden value changes where `InstantClock` added up two waits that were armed together.

## elt's `ran()`, before and after

Before: the three copies in `web-source.test.ts`, `origins.test.ts` and `link-discovery.test.ts` of `@eltjs/source-web-pages`. Each one fires the next timer whenever the run has not settled in one turn, also while a request is in flight.

```ts
function settled(promise: Promise<unknown>) {
  return Promise.race([promise.then(() => true), setImmediate(false)]);
}

async function ran(run: Promise<unknown>, time: Clock) {
  while (!(await settled(run)))
    if (time.fake.countTimers() > 0) time.fake.next();
}

await ran(running, time);
```

After: the copies and the file's `clock()` helper are deleted. The crawler's visits are an attached target, so each step waits for the visit in flight.

```ts
await using clock = new TestClock(t, Date.UTC(2026, 0, 1));
// … the pipeline takes `clock` …
await clock.until(running);
```

## An elt watch test, before and after

Before: elt `packages/sources/web/pages/src/web-source.test.ts`, "a watched input whose read failed before its crawl began … is read again when its starting URL is due as a failed one" (abridged). It steps a sinon clock 100 ms for each 10 ms of real time, and it races the watch against a real timer.

```ts
const clock = createClock(Date.now());
// … the server records feedAsked.push(clock.now) …
const watch = ingestion.watch({ signal: controller.signal });
const passed = <T>(pending: Promise<T>) =>
  waitFor(
    async () => {
      await clock.tickAsync(100);
      return Promise.race([
        pending,
        Promise.reject(
          new assert.AssertionError({ message: 'The watch ran no pass' }),
        ),
      ]);
    },
    { signal: t.signal, interval: 10 },
  );
const failed = await passed(watch.next());
const failedAt = clock.now;
const next = watch.next();
await clock.tickAsync(1_000);
const early = await Promise.race([
  next.then(() => 'a pass'),
  setTimeout(1_000, 'no pass'),
]);
const due = await passed(next);
assert.equal(early, 'no pass');
```

After: the clock moves from timer to timer until the pass ends, and each step waits for the crawler's visit in flight. The check for "no pass before 2 s" reads the clock, not a real race.

```ts
await using clock = new TestClock(t, Date.UTC(2026, 0, 1));
// … the server records feedAsked.push(clock.Date.now()) …
const watch = ingestion.watch({ signal: controller.signal });
const failed = await clock.until(watch.next());
const failedAt = clock.Date.now();
const next = watch.next();
await clock.tick(1_999);
assert.deepEqual(
  feedAsked.filter((at) => at > failedAt),
  [],
);
const due = await clock.until(next);
```

A watch whose pass needs no move of the clock steps after the pass, with no attached target. This is elt's google-health watch test (#7120), which today runs a clock a thousand times as fast as real time:

```ts
await using clock = new TestClock(t, Date.UTC(2026, 0, 1));
const watch = pipeline.watch({
  signal: AbortSignal.any([controller.signal, t.signal]),
});
const first = await watch.next(); // the first pass runs at once
for (const _ of [1, 2, 3]) {
  // The check has armed its next timer: the watch waits on the clock again.
  await waitFor(() => assert.equal(clock.countTimers(), 1), {
    signal: t.signal,
  });
  await clock.next(); // a check that finds nothing moved
}
devices[0] = {
  lastSyncTime: '2026-10-15T09:00:00Z',
  name: 'users/1/pairedDevices/1',
};
await waitFor(() => assert.equal(clock.countTimers(), 1), { signal: t.signal });
const pending = watch.next();
await clock.next(); // the check finds the sync and wakes every stream
const second = await pending;
```

## What is deleted from `src/clock`

| File                     | Lines | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scope.ts`               | 378   | Deleted: the `AsyncLocalStorage` scope, the `createHook`, the diagnostics-channel subscribers (`http`, `undici`, `http2`, `net`), the wait list `WAITS`, the type `IdleClockTimer`, `Request`, `outside()` and the drain of the scope.                                                                                                                                                                                                               |
| `idle-clock.ts`          | 162   | Deleted. `test-clock.ts` takes its place: its own sorted timer list (pg-boss `#schedule` and `#insert`), `attach`, the settle, the four steps, the abort and the disposal. No sinon clock, no `Cond`, no `#drive` loop.                                                                                                                                                                                                                              |
| `pending-work.ts`        | 41    | The kinds `'request'` and `'operation'` are deleted. The kinds `'target'` and `'step'` take their place. `describe()` and `PendingWorkError` stay. `DeadlockError` is new.                                                                                                                                                                                                                                                                           |
| `idle-clock.test.ts`     | 561   | Deleted. `test-clock.test.ts` takes its place (ADR 0056, Confirmation). It keeps the claims of five tests: the 10 s wait, the order at one instant, `setSystemTime`, `PendingWorkError` and the diagnostic of a timed-out test. The other tests check the inference: a file write, `Immediate` chains, a file close, a real timer, `http`, `fetch`, undici, h2c, a pooled socket, a request at the disposal and a clock in a clock. They go with it. |
| `idle-clock-msw.test.ts` | 36    | Renamed to `test-clock-msw.test.ts`. It takes `TestClock` and steps with `tick(1_000)`. Its claim stays: a timer's callback runs in the async context that armed it.                                                                                                                                                                                                                                                                                 |
| `index.ts`               | 2     | Exports `TestClock`, `PendingWork`, `PendingWorkError` and `DeadlockError`.                                                                                                                                                                                                                                                                                                                                                                          |

Outside `src/clock`, the same change edits: `package.json` (`@sinonjs/fake-timers` back to `devDependencies`), the README section "Move a test's clock only while the test is idle", its `API` block and its ADR list, the `CONTEXT.md` terms, the `watchTimeouts` row of [copied-code.md](../copied-code.md) (the override for this clock ends), the status of ADR 0055, and the note on root ADR 0004. The parked S4 work (`~/.claude/scratch/idleclock-s4/parked/`) is not applied.
