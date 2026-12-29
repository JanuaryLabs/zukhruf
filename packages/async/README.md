# @zukhruf/async

Helpers for code that waits for promises: `untilAborted` cancels a wait, `Latch` holds callers until something happened, `Future` gives callers the value or the failure of work that ends once, `Lock` lets one caller at a time do a thing, `SemaphoreSlim` lets a number of callers at a time do it, `TokenBucketRateLimiter` lets callers through at a rate, `SlidingWindowRateLimiter` lets at most a number of callers through in any window of time, `WaitGroup` waits until the work in flight is done, `RefCount` keeps the process alive only while work holds a handle, `Cond` wakes every caller that waits now, `delay` waits a fixed time on a clock, `timeout` stops a wait after a time on a clock, `poll` calls an attempt again until it gives a value, `Backoff` gives a longer wait before each retry, `ChangeWatcher` reads gauges again and again and tells which values changed, and `ErrGroup` runs works with a limit and stops them all at the first failure. Many packages of this workspace use them, for example `@zukhruf/mutex`, `@zukhruf/pool`, `@zukhruf/ssh` and `@zukhruf/testing`.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/async
```

```ts
import { Lock, timeout } from '@zukhruf/async';

const writes = new Lock();
using limit = timeout(5_000, { clock: globalThis });

const order: number[] = [];
await Promise.all(
  [1, 2, 3].map((n) =>
    writes.run(async () => order.push(n), { signal: limit.signal }),
  ),
);
console.log(order); // [ 1, 2, 3 ]
```

The lock runs the three works one at a time, in the order of the calls. The timeout stops each wait for the lock after 5 seconds.

## Cancel a wait

A caller waits for a promise. The caller wants to stop the wait when a signal aborts, for example after a time limit, or when the user stops the program. `untilAborted` gives a promise that settles in the same way as the promise of the caller. When the signal aborts first, it rejects with the reason of the signal.

```ts
import { untilAborted } from '@zukhruf/async';

const report = buildReport(); // The work. It does not take a signal.
const value = await untilAborted(report, AbortSignal.timeout(5_000));
```

- When `report` settles first, `value` is its value, or the call rejects with its error.
- When the 5 seconds end first, the call rejects with the reason of the signal: a `TimeoutError`.
- When the signal aborted before the call, the call rejects at once.
- When the signal is `undefined`, the call settles in the same way as `report`.

## A cancel stops the wait, not the work

`untilAborted` cannot stop the work. In the example, `buildReport` continues after the cancel. Thus a caller that cancels must deal with the work that continues. For example, a caller of `TicketQueueFileStore` of `@zukhruf/mutex` that cancels keeps its place in the line, and the next caller removes its ticket at its next poll ([acquire modes](../mutex/docs/concepts/acquire-modes.md)). A caller of `MemoryStore` that cancels leaves the line, because `MemoryStore` keeps a `Lock` for each key (694ed538, "a waiting caller that cancels rejects with its reason, and the callers after it still get the key" in `packages/mutex/src/lock-stores/acquire-modes.test.ts`).

To stop the work too, give the signal to the work, for example `fetch(url, { signal })`.

## The wait ends also when another listener stops the event

An `AbortSignal` is an `EventTarget`. A listener of the `abort` event can call `event.stopImmediatePropagation()`. Then the listeners that were added after it do not run. A caller often shares its signal with other code. Thus a wait that listens with `addEventListener` can stay pending after the abort.

`untilAborted` listens through `events.addAbortListener` of Node.js. That listener runs also on a stopped event. See [ADR 0001](./docs/adr/0001-a-wait-listens-for-the-abort-through-addabortlistener.md).

## No listener stays on the signal

When the promise settles, `untilAborted` removes its listener. Thus many waits on one signal that lives long, for example a signal that stops a server, do not add listeners to it.

## Wait until something happened, with a latch

A latch starts closed. It opens once, with a value. A wait on a closed latch ends when the latch opens, and gets the value. A wait on an open latch ends at once, with the same value. A latch never closes again, and a second `open` changes nothing.

```ts
import { Latch } from '@zukhruf/async';

const released = new Latch(); // Carries no value.
const done = new Latch<string>(); // Carries a string.

done.open('report');
const value = await done.wait(); // 'report'
```

A latch never rejects. It keeps its value in a box, so it never adopts a promise, whatever its type. Thus a class can keep a latch in a field: the latch cannot fail before somebody awaits it. A latch whose type names a promise refuses one at compile time, because a wait would adopt the promise and could then reject. To share the outcome of work that can fail, use a future. See [Give callers the outcome of work that can fail, with a future](#give-callers-the-outcome-of-work-that-can-fail-with-a-future) and [ADR 0002](./docs/adr/0002-a-latch-carries-a-value-never-a-failure.md).

To stop a wait on a latch, cancel it: `untilAborted(latch.wait(), signal)`.

A latch always starts closed. Each latch that a caller opened at once was a lock or a wait group: it ran work in order, or it waited until a count of work was zero. To run work one at a time, see [Let one caller at a time do a thing, with a lock](#let-one-caller-at-a-time-do-a-thing-with-a-lock) (#4519). To wait until a count of work is zero, see [Wait until the work in flight is done, with a wait group](#wait-until-the-work-in-flight-is-done-with-a-wait-group) (#4527).

## Give callers the outcome of work that can fail, with a future

A future holds the outcome of work that ends once: a value or a failure. `resolve` settles it with a value, and `reject` settles it with a failure. A wait on the future ends when it settles: it gets the value, or it rejects with the reason. A wait that starts after the future settled ends at once, with the same value or the same reason.

```ts
import { Future } from '@zukhruf/async';

const report = new Future<string>();

report.resolve('done');
const value = await report.wait(); // 'done'

const failed = new Future<string>();
failed.reject(new Error('disk full'));
await failed.wait(); // Rejects with the error 'disk full'.
```

`Future.run(work)` starts the work and gives a future that settles with its outcome:

```ts
// Each caller that waits gets the same value, and the read runs once.
const config = Future.run(() => readFile('config.json', 'utf8'));
```

- The first `resolve` or `reject` settles the future. A later `resolve` or `reject` changes nothing.
- A future keeps its failure as data, and only a wait rejects. Thus a failure that nobody waits for leaves no unhandled rejection, and a class can keep a future in a field.
- A future whose type names a promise refuses one at compile time in `resolve`, because a wait would adopt the promise.
- `run` turns a work that throws at once into a failure of the future, as a work that rejects. `run` itself never throws.
- To stop a wait on a future, cancel it: `untilAborted(future.wait(), signal)`. The work continues.

A future holds a latch that carries the outcome as a `PromiseSettledResult`. See [ADR 0014](./docs/adr/0014-a-future-keeps-its-failure-as-data-and-only-a-wait-rejects.md).

## Let one caller at a time do a thing, with a lock

A lock lets one caller at a time hold it. The other callers wait in a line, and they get the lock in the order in which they came. `run` holds the lock while the work runs, and frees it when the work ends, also when the work fails.

```ts
import { Lock } from '@zukhruf/async';

const writes = new Lock();

// Two writes of the state file never overlap, and they run in the order of the calls.
await writes.run(() => writeState(state), { signal });
```

To hold the lock for more than one call, acquire it. Dispose the handle to free the lock: `using` frees it at the end of the block.

```ts
{
  using held = await writes.acquire({ signal });
  const state = await readState();
  await writeState({ ...state, count: state.count + 1 });
}
```

- A failed work rejects `run` with its error, and the next caller then gets the lock. A failed write thus never stops the writes after it.
- When `signal` aborts while the caller waits, the caller leaves the line, and the call rejects with the reason of the signal. The work of a cancelled `run` never starts.
- When `signal` aborted before the call, the call rejects at once, and the caller takes nothing, also when the lock is free.
- `tryAcquire()` gives the handle only when the lock is free and nobody waits, else `undefined`. It never goes before a caller in the line.
- A second dispose of one handle frees nothing.
- A lock is not reentrant: a holder that acquires again waits for itself.
- To limit the wait, give the signal of a `timeout`. See [Stop a wait after a time](#stop-a-wait-after-a-time).

A lock is a semaphore of one permit. See [ADR 0013](./docs/adr/0013-a-lock-is-a-semaphore-of-one-that-grants-in-order-and-a-cancel-leaves-the-line.md).

## Let a number of callers at a time do a thing, with a semaphore

A semaphore has a count of permits. A caller that finds a free permit holds it at once. A caller that finds no free permit waits in a line, and the permits go to the line in the order in which the callers came. Dispose the permit to give it back.

```ts
import { SemaphoreSlim } from '@zukhruf/async';

// At most 4 downloads at the same time.
const downloads = new SemaphoreSlim(4);

async function download(url: string) {
  using permit = await downloads.acquire({ signal });
  return fetch(url, { signal });
}
```

- A dispose gives the permit to the first caller in the line at once. Thus `tryAcquire()` gives `undefined` while callers wait, also just after a dispose.
- A cancel, a cancel before the call and a second dispose have the same rules as for a lock.
- When the turn of a caller comes in the same step as its cancel, the cancel wins, and the permit passes on to the next caller.
- The constructor throws a `RangeError` for a count of permits that is not a positive integer.

## Let callers through at a rate, with a token bucket

A token bucket holds at most `tokenLimit` tokens and starts full. Each `replenishmentPeriod` adds `tokensPerPeriod` tokens, up to `tokenLimit`. Each acquire spends one token. A caller that finds no token waits in a line, and the tokens go to the line in the order in which the callers came.

```ts
import { TokenBucketRateLimiter } from '@zukhruf/async';

// At most 60 requests a minute, and a burst of at most 10.
const requests = new TokenBucketRateLimiter({
  tokenLimit: 10,
  tokensPerPeriod: 1,
  replenishmentPeriod: 1_000,
  clock: globalThis,
});

async function call(url: string) {
  using _token = await requests.acquire({ signal });
  return fetch(url, { signal });
}
```

- A spent token never comes back: its dispose does nothing. The token is a `Disposable` so that a token bucket and a semaphore fit one `acquire({ signal }): Promise<Disposable>`: the `RateLimiter` type, which both implement, as .NET's limiters derive from its `RateLimiter`. Code that takes a `RateLimiter`, as the rate-limit middlewares of `@zukhruf/model-middleware` do, takes either.
- The bucket counts the tokens from the time on the clock when a caller asks. It sets one timer, for the end of the period, only while a caller waits, so a bucket that nobody waits on keeps no timer and does not keep the process alive. A caller that waits keeps the process alive until it gets its token or cancels.
- `tryAcquire()` spends a token only when one is free and nobody waits, else it gives `undefined`. It never goes before a caller in the line.
- A cancel, a cancel before the call, and a cancel in the same step as the turn have the same rules as for a semaphore. A caller that cancels takes no token.
- A period longer than one timer can hold runs on a chain of timers, as [ADR 0009](./docs/adr/0009-a-wait-longer-than-one-timer-runs-on-a-chain-of-timers.md) says for a wait.
- The constructor throws a `RangeError` when `tokenLimit` or `tokensPerPeriod` is not a positive integer, or when `replenishmentPeriod` is not a positive, finite number of milliseconds.

See [ADR 0025](./docs/adr/0025-a-token-bucket-rate-limiter-spends-a-token-per-acquire-and-grants-in-order.md).

## Let at most a number of callers start in any window of time, with a sliding window

Some APIs state their limit as "at most N requests in a period": NCBI E-utilities allows 3 a second (10 with a key), and Crossref's polite pool allows 3 a second for filter queries. The server counts on its own clock, which is not aligned with ours. So the client must keep every window of that length under N, wherever it starts. That is a sliding window.

A sliding window lets at most `permitLimit` acquires through in any `window` milliseconds. It keeps the time of each of the last `permitLimit` grants. A caller goes through when fewer than `permitLimit` grants are younger than `window`. Otherwise it waits in a line until the oldest of them is `window` old. The line goes in the order in which the callers came.

```ts
import { SlidingWindowRateLimiter } from '@zukhruf/async';

// NCBI: at most 3 requests in any second.
const requests = new SlidingWindowRateLimiter({
  permitLimit: 3,
  window: 1_000,
  clock: globalThis,
});

async function call(url: string, signal: AbortSignal) {
  using _start = await requests.acquire({ signal });
  return fetch(url, { signal });
}
```

- A new limiter lets `permitLimit` callers through at once. After that, each grant frees its place exactly `window` after its own time. When callers keep coming, the throughput is `permitLimit` in each `window`, and no window holds more.
- The window is exact. .NET's `SlidingWindowRateLimiter` splits the window into segments and lets up to 2 × `permitLimit` through in one sliding window; this one keeps the grant times, as p-queue's `strict` mode does.
- A grant is spent, never given back: its dispose does nothing, as for a token bucket. It is a `Disposable` so that the limiter is a `RateLimiter`, like `SemaphoreSlim` and `TokenBucketRateLimiter`.
- The window counts grants, not starts. Start the work right after the acquire. Something awaited between the two lets the starts bunch together, and then the server can see more than `permitLimit` in one of its windows. To also cap the requests in flight, take a `SemaphoreSlim` permit first and then the window's grant, so that the grant and the start happen in the same step.
- The limiter keeps `permitLimit` numbers, whatever the traffic. It reads the clock when a caller asks. It sets one timer, for the moment the oldest grant leaves the window, and only while a caller waits. So a limiter that nobody waits on keeps no timer and does not keep the process alive. A caller that waits keeps the process alive until it gets its grant or cancels.
- A timer that fires late on a busy event loop delays the grant but never breaks the bound: the limiter records the time on the clock when it grants.
- `tryAcquire()` grants only when a place is free and nobody waits. Otherwise it gives `undefined`. It never goes before a caller in the line.
- A cancel follows the rules of a semaphore. A signal that aborted before the call rejects with its reason, also when a place is free, and takes no place. A caller that cancels while it waits leaves the line. When the turn comes in the same step as the cancel, the limiter forgets that grant, so the next caller in the line, or the next caller to come, gets the place at once.
- A window longer than one timer can hold runs on a chain of timers ([ADR 0009](./docs/adr/0009-a-wait-longer-than-one-timer-runs-on-a-chain-of-timers.md)).
- The constructor throws a `RangeError` when `permitLimit` is not a positive integer, or when `window` is not a positive, finite number of milliseconds.

See [ADR 0026](./docs/adr/0026-a-sliding-window-rate-limiter-keeps-the-times-of-the-last-grants-and-grants-in-order.md).

### Sliding window or token bucket

Both let callers through at a rate. They differ in what they promise about any window of time.

|                                   | `SlidingWindowRateLimiter`                                                                                                       | `TokenBucketRateLimiter`                                                                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Promise                           | At most `permitLimit` in any `window`, wherever the window starts                                                                | On average, `tokensPerPeriod` for each `replenishmentPeriod`, with bursts of up to `tokenLimit`                                                   |
| Worst sliding window at full rate | `permitLimit`                                                                                                                    | `tokenLimit + tokensPerPeriod`: 2N for a bucket of N per period                                                                                   |
| After an idle time                | `permitLimit` at once                                                                                                            | `tokenLimit` at once                                                                                                                              |
| State                             | the last `permitLimit` grant times                                                                                               | one count and one time                                                                                                                            |
| Pick it when                      | the API says "N requests per period" and answers a 429 above it: NCBI, Crossref (`x-rate-limit-limit` / `x-rate-limit-interval`) | the API states a rate with a burst, or a small overshoot at a period boundary costs nothing, and the burst size and refill pace must be set apart |

A bucket cannot do the sliding window's job: any bucket with a burst of at least 1 and a rate of N a period lets more than N into some window.

## Wait until the work in flight is done, with a wait group

A wait group counts the work in flight. `add` gives a token, and the wait group counts the token until you dispose it. A wait ends when the count is zero. After zero, the count can go up again, as in a Go `sync.WaitGroup`.

```ts
import { WaitGroup } from '@zukhruf/async';

const commands = new WaitGroup();

async function handle(command: Command) {
  using _command = commands.add();
  await run(command);
}

// At shutdown: stop new commands, then wait for the commands that run.
await commands.wait({ signal });
```

- A wait on a count of zero ends at once.
- A wait on a count above zero ends when the count next reaches zero. Each wait that started before that zero ends, also when an `add` follows the zero in the same step. A wait that starts after that `add` waits for the new work.
- A second dispose of one token changes nothing.
- When `signal` aborts during the wait, the wait rejects with the reason of the signal, and its listener leaves the signal. The count does not change, and the work continues.
- When `signal` aborted before the call, the wait rejects at once, also when the count is zero.
- No listener stays on the signal after a wait ends, so a signal that lives long can serve many waits.

A wait group holds a latch, and puts a new latch in its place each time the count reaches zero. See [ADR 0015](./docs/adr/0015-a-wait-group-counts-disposable-tokens-and-may-count-up-again-after-zero.md).

## Keep the process alive only while work holds a handle, with a ref count

A ref count keeps a handle of the event loop ref'd while work holds it, and unrefs it when no work does, so an idle client or socket does not keep the process alive. `hold` gives a token, and the ref count holds the handle until you dispose the token. The handle is anything with `ref()` and `unref()`: a socket, a server, a timer, an SSH client.

```ts
import { RefCount } from '@zukhruf/async';

const refs = new RefCount(client);
client.unref();

async function request(command: Command) {
  using _request = refs.hold();
  return await client.send(command);
}
```

- The first hold refs the handle. The dispose of the last hold unrefs it.
- A second dispose of one token changes nothing.
- The constructor leaves the handle as it is, ref'd or unref'd.
- What counts as work stays with you: a channel in use, a request that waits for its answer.

Some work has no handle of its own to hold: a wait for a byte on a socket that keeps no process running. An `IdleHandle` has nothing to do and starts unref'd, so a ref count on it keeps the process running for that work only.

```ts
import { IdleHandle, RefCount } from '@zukhruf/async';

const waits = new RefCount(new IdleHandle());

async function firstByte(socket: Socket) {
  using _waiting = waits.hold();
  return await once(socket, 'data');
}
```

libuv keeps one flag for each handle, not a count, so code that shares one handle between many users counts on top of it, as Node does for the IPC channel of a child process (`refCounted` and `unrefCounted`). See [ADR 0017](./docs/adr/0017-a-ref-count-holds-a-handle-ref-d-while-work-holds-a-token.md).

## Wake every caller that waits now, with a cond

A cond wakes the callers that wait for a change of a state. `broadcast()` ends each wait that started before it. A cond carries no value, so a woken caller checks its state again, and waits again when the state has not changed.

```ts
import { Cond } from '@zukhruf/async';

const arrived = new Cond();
const queue: Job[] = [];

function give(job: Job) {
  queue.push(job);
  arrived.broadcast();
}

async function take(signal: AbortSignal) {
  while (queue.length === 0) await arrived.wait({ signal });
  return queue.shift();
}
```

- A wait starts in the step of the call. Thus a wait that starts just before a broadcast, in the same step, ends at that broadcast, and a check of the state followed by a wait cannot miss a broadcast.
- A broadcast keeps nothing. A wait that starts after a broadcast waits for the next one.
- A broadcast with no wait changes nothing.
- When `signal` aborts during the wait, the wait rejects with the reason of the signal, and its listener leaves the signal. The other waits still end at the next broadcast.
- When `signal` aborted before the call, the wait rejects at once.
- No listener stays on the signal after a wait ends, so a signal that lives long can serve many waits.

A cond is the one of Go `sync.Cond`, without its lock: the step of the call does the job of the lock. A cond holds a latch, and puts a new latch in its place at each broadcast. See [ADR 0016](./docs/adr/0016-a-cond-wakes-the-waits-that-started-before-a-broadcast-and-keeps-nothing-for-a-later-wait.md).

## Poll an attempt until it gives a value

An attempt tries to get a value now, and it does not wait. For example, it tries to take a lock that another process can hold. The attempt gives the value, or `undefined` when there is no value yet. `poll` calls the attempt. When the attempt gives `undefined`, `poll` waits `interval` milliseconds, and then it calls the attempt again. When the attempt gives a value, `poll` resolves with that value.

```ts
import { poll } from '@zukhruf/async';

// queue.take() gives the next job, or undefined when the queue is empty.
const job = await poll(() => queue.take(), {
  interval: 100,
  signal,
  clock: globalThis,
});
```

- Only `undefined` means "no value yet". `null`, `0` and `false` are values.
- An error from the attempt rejects `poll` with the same error. `poll` does not call the attempt again after an error. To try an operation again after an error, see `patiently` of `@zukhruf/fs`.
- When `signal` aborts during a wait, `poll` stops the timer of the wait and rejects with the reason of the signal. A cancel does not stop an attempt that runs.

### Stop at a deadline

A deadline is a time from `clock.performance.now()`, not a duration. Compute it from the clock that you give to `poll`. After the deadline, an attempt that gives `undefined` resolves `poll` with `undefined`. An attempt that gives a value still resolves `poll` with the value.

```ts
const clock = globalThis;
const deadline = clock.performance.now() + 5_000;
const job = await poll(() => queue.take(), {
  interval: 100,
  signal: undefined,
  clock,
  deadline,
});
// job is undefined when the queue stayed empty for 5 seconds.
```

- The first attempt always occurs, also when the deadline is already in the past. Thus a deadline of `clock.performance.now()` gives one attempt.
- A deadline from another clock is wrong for the wait. The type can not find this mistake, because both are numbers.
- One deadline can stop many polls. A campaign of `@zukhruf/election` uses one deadline for all its attempts.
- Without a deadline, the type of the result has no `undefined`.

### Let the process end during a poll

A Node.js process ends when it has no more work. A timer is work. Thus the wait between two attempts keeps the process alive. Some polls run in the background, and their process must be able to end during the poll. For example, a server that does not keep its process alive must not watch a lock with a poll that does.

For such a poll, give `ref: false`. Then the wait does not keep the process alive. The process can end while the poll is pending, and the poll then never resolves.

```ts
// The worker takes jobs, but it does not keep the process alive.
poll(() => queue.take(), {
  interval: 100,
  signal,
  clock: globalThis,
  ref: false,
}).then(run);
```

- With `ref: false`, `poll` calls `unref()` on the timer that `clock.setTimeout` gives, when the timer has one. The timers of Node.js and of `createClock()` have it.
- Without `ref`, Node.js keeps its default: the wait keeps the process alive.
- `ref` changes only the wait between two attempts. An attempt that runs can keep the process alive.

See [ADR 0003](./docs/adr/0003-the-election-and-the-file-lock-stores-poll-through-one-function.md).

## Watch values for a change

A value can change while you are not looking, for example the `data_version` of a SQLite file. To see the changes, read the value again and again. `ChangeWatcher` does this for you. Give it gauges: a gauge is a value that the watcher reads at each check. Each check reads each gauge one time, all at the same time, and gives the outcome of each gauge: `changed`, `unchanged` or `failed`.

```ts
import { ChangeWatcher, Gauge } from '@zukhruf/async';

class MessagesVersion extends Gauge<number> {
  protected async read() {
    return version.current;
  }
}

const messages = new MessagesVersion();
const watcher = new ChangeWatcher([messages], {
  interval: 1_000,
  timeout: 1_000,
  clock: globalThis,
});
for await (const outcomes of watcher.watch(signal)) {
  if (outcomes.get(messages)?.state === 'changed') await copyMessages();
}
```

- The first check reads at once. Each gauge that it can read changed: you have never seen its value.
- After each check, the watcher waits `interval` milliseconds after you ask for the next check. A slow loop body thus never gets two checks with no wait between them.
- A check that found no change gives each gauge `unchanged`. Use it when you must know that a check occurred, for example to record that a value is still current.
- A value is a primitive (a string, a number, a bigint, a boolean, `null` or `undefined`) or a list of values. The watcher compares it with `Object.is` to its value at the previous check, member by member for a list. Thus `NaN` does not change at each check.

### A failed read fails only its gauge

When the read of a gauge fails, its outcome is `failed`, with the error. The other gauges of the check go on. A failed gauge keeps its last value: after it recovers, it changed only when its value differs from that last value. You decide what a failure means, for example to stop your loop.

The reads of one check have `timeout` milliseconds. A read that takes longer fails with a `TimeoutError`, also a read that never answers. Give `check.signal` to the I/O of a read, so that the read stops too.

When the timeout aborts `check.signal`, the watcher waits one turn of the event loop for each read that runs. A read that rejects in that turn fails with its own error. Thus a read can tell what it was doing: reject with an error that names the step and has the reason as its cause, for example `new Error('timed out in open after 200 ms', { cause: check.signal.reason })`. A read that does not reject in that turn, also a read that never answers or that gives a value, fails with the `TimeoutError`. See [ADR 0019](./docs/adr/0019-at-the-timeout-of-a-check-a-read-that-rejects-within-one-turn-of-the-event-loop-fails-with-its-own-error.md).

### Watch a target that can be unavailable

A target can be unavailable: not there, or kept from your process. For example, a file is removed, or a disk is unplugged. Extend `TargetGauge` for a gauge of such a target. `readTarget` reads the value, and `unavailable(error)` says whether an error of that read means that the target is unavailable. The value of the gauge is then `undefined`. Each other error fails the gauge, as in the section above.

```ts
import { rm, stat, writeFile } from 'node:fs/promises';

import { ChangeWatcher, TargetGauge } from '@zukhruf/async';

class FileSize extends TargetGauge<number> {
  readonly #path: string;

  constructor(path: string) {
    super();
    this.#path = path;
  }

  protected async readTarget() {
    const { size } = await stat(this.#path);
    return size;
  }

  protected unavailable(error: unknown) {
    return Error.isError(error) && 'code' in error && error.code === 'ENOENT';
  }
}

const notes = new FileSize('notes.txt');
const checks = new ChangeWatcher([notes], {
  interval: 100,
  timeout: 1_000,
  clock: globalThis,
}).watch(new AbortController().signal);
const next = async () => (await checks.next()).value?.get(notes)?.state;

await writeFile('notes.txt', 'one');
console.log('there:', await next());
await rm('notes.txt');
console.log('away:', await next());
console.log('still away:', await next());
await writeFile('notes.txt', 'two');
console.log('back, with the same size:', await next());
await rm('notes.txt');
```

Output:

```
there: changed
away: changed
still away: unchanged
back, with the same size: changed
```

- A target that goes away changed, and it changed again when it comes back, also with the value that it had before. A gauge that fails while its target is away misses that return: it keeps its last value, so the same program with `Gauge` prints `failed`, `failed`, then `unchanged`.
- A target that is unavailable at the first check changed, as each gauge that the first check reads.
- `undefined` means only that the target is unavailable, so the type of a reading cannot contain it. Use `null` for a target that is there and has no value.
- A gauge that reads a target gauge with `value(check)` gets `undefined` too. A group with an unavailable member does not fail.

See [ADR 0027](./docs/adr/0027-a-gauge-of-a-target-reads-undefined-when-its-target-is-unavailable.md).

### Watch many values

Give the watcher many gauges. It reads each one at each check, and gives an outcome for each.

When one read gives the values of many keys, for example one query that gives a count for each table, write a `Collector`. Its `collect` runs one time in each check, however many of its keys you watch. `collector.gauge(key)` gives the gauge of one key. Its value is `undefined` when the read did not give the key, so a key that appears or disappears changed.

```ts
class RowCounts extends Collector<string> {
  protected collect(check: Check) {
    return session.rowCounts(check.signal);
  }
}

const rows = new RowCounts();
const notes = rows.gauge('[dbo].[notes]');
const orders = rows.gauge('[dbo].[orders]');
const watcher = new ChangeWatcher([notes, orders], {
  interval: 30_000,
  timeout: 10_000,
  clock,
});
```

A `Group` is a gauge made of gauges. It changed when one of its members changed, and it failed when one of its members failed. Watch one group for each thing that you refresh, for example one table and the gauges that see its changes.

A `Period` is the count of whole periods since the watch started. Put it in a group to read again on a schedule, also when no other gauge saw a change:

```ts
const hour = new Period(60 * 60_000);
const table = new Group([rows.gauge('[dbo].[notes]'), hour]);
```

### Stop the watch

When `signal` aborts, the loop ends with no error: during the wait, during the reads, and also while your loop body holds a check. The timer stops. When the signal aborted before the call, the loop ends before the first read. An abort does not stop a read that runs, but `check.signal` tells it.

To reject when the signal aborts, call `signal.throwIfAborted()` after the loop.

See [ADR 0004](./docs/adr/0004-a-change-watcher-yields-each-check-with-the-keys-that-changed.md) and [ADR 0008](./docs/adr/0008-a-change-watcher-reads-gauges.md).

## Wait a fixed time

`delay` waits a number of milliseconds on the clock that you give, as `setTimeout` of `node:timers/promises` does on the real clock.

```ts
import { delay } from '@zukhruf/async';

// Wait 100 ms between two tries to reach the server.
await delay(100, { clock: globalThis, signal });
```

- When `signal` aborts, also before the call, the timer stops and `delay` rejects with the reason of the signal.
- No listener stays on the signal after `delay` settles, so a signal that lives long can serve many waits.
- With `ref: false`, the timer does not keep the process alive.
- A wait can be longer than one timer can hold. A timer of Node.js holds at most 2^31-1 ms, about 24.8 days, and fires a longer delay after 1 ms. `delay` then waits on a chain of timers of at most 2^31-1 ms, so a wait of 30 days lasts 30 days. Thus `poll`, `timeout` and the `interval` and `timeout` of `ChangeWatcher` can also be that long.

See [ADR 0009](./docs/adr/0009-a-wait-longer-than-one-timer-runs-on-a-chain-of-timers.md).

## Wait longer before each retry

A caller tries an operation again after it failed: a retry. To give the other side time to recover, the caller waits longer before each retry, up to a limit. `Backoff` gives that wait. Configure it once, and give it the number of retries before this wait: 0 before the first retry. Then wait with `delay`.

```ts
import { Backoff, delay } from '@zukhruf/async';

const backoff = new Backoff({
  initial: 25,
  multiplier: 1.6,
  max: 1_000,
  jitter: { kind: 'ratio', ratio: 0.2 },
});
for (let retries = 0; !(await connect()); retries++) {
  await delay(backoff.duration(retries), { clock: globalThis, signal });
}
```

- Without jitter, the wait is `min(max, initial · multiplier^retries)`: here 25, 40, 64, 102.4… ms, and 1,000 ms from the ninth wait.
- `Backoff` keeps no state. You keep the count of retries, and you decide when to stop, when to start again from 0, and which failures to try again.
- The wait is a number of milliseconds, so you can also store it, for example as the next start time of a job.

### Spread the retries of many callers

Many callers that failed at the same time retry at the same time, and they can fail again together. A jitter makes each wait random, so the retries spread. `random` gives a number in [0, 1), `Math.random` by default. Give a function that returns known numbers to get known waits in a test. `d` is the wait without jitter.

| `jitter`                      | Wait                                                                                  | From                                      |
| ----------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------- |
| `{ kind: 'none' }`            | `d`                                                                                   |                                           |
| `{ kind: 'ratio', ratio: r }` | `d` ± `r · d`, for every wait, the first one too. A wait can be up to `(1 + r) · max` | cenkalti/backoff, gRPC connection backoff |
| `{ kind: 'full' }`            | from 0 to `d`                                                                         | AWS, full jitter                          |
| `{ kind: 'equal' }`           | from `d / 2` to `d`                                                                   | AWS, equal jitter                         |

The constructor throws a `RangeError` for an `initial` that is not a positive, finite number, a `multiplier` below 1, a `max` below `initial` or not finite, and a `ratio` that is not above 0 and at most 1. `duration` throws a `RangeError` for a count that is not an integer of 0 or more.

See [ADR 0011](./docs/adr/0011-a-back-off-gives-the-wait-before-a-retry-and-keeps-no-state.md).

## Stop a wait after a time

`timeout` gives a signal that aborts after a number of milliseconds on the clock that you give, as `AbortSignal.timeout` does on the real clock. Give the signal to a wait. Dispose the timeout when the wait ends.

```ts
import { timeout } from '@zukhruf/async';

// Stop the read when the server does not answer in 5 seconds.
using limit = timeout(5_000, { clock: globalThis });
const state = await readState(container, { signal: limit.signal });
```

- The signal aborts with a `DOMException` whose name is `TimeoutError`, as the signal of `AbortSignal.timeout` does.
- A disposal stops the timer, and the signal then does not abort. `using` disposes the timeout at the end of the block.
- The timer does not keep the process alive, as the timer of `AbortSignal.timeout` does not. The work that the timeout limits, such as a request, keeps the process alive. Give `ref: true` when the signal must abort also while no other work keeps the process alive: `timeout(ms, { clock, ref: true })`.
- To stop a wait at the timeout or at the signal of the caller, give `AbortSignal.any([signal, limit.signal])`.
- The time runs in ten parts, each on one timer of at most 2^31-1 ms, so a timeout can be longer than one timer can hold.
- A part that ends late uses up only its own length. On macOS, a timer of Node.js counts the time of a system sleep, so a timer that was running when the computer slept fires at the wake. The timeout then still gives the wait the rest of its time: a timeout of 5 seconds that slept in its first half second aborts 4.5 seconds after the wake, not at the wake. A process that the system stopped gets the same.

See [ADR 0006](./docs/adr/0006-a-timeout-is-a-signal-on-the-clock-that-the-caller-gives.md), [ADR 0010](./docs/adr/0010-a-timeout-counts-its-time-in-parts.md) and [ADR 0012](./docs/adr/0012-a-timeout-keeps-the-process-alive-only-when-the-caller-says-so.md).

## Run a wait on a clock

Each wait of `poll` and `ChangeWatcher` runs on the clock that you give. In production, give `globalThis`: the wait then uses the timers of Node.js. In a test, give a fake clock. The test then moves the time, and the wait takes no real time.

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';

import { poll } from '@zukhruf/async';
import { waitFor } from '@zukhruf/testing/async';

test('a job that comes during the second wait', async (t) => {
  const clock = createClock();
  const jobs: string[] = [];
  const job = poll(async () => jobs.shift(), {
    interval: 1_000,
    signal: undefined,
    clock,
  });

  // The first attempt gave no job, so the poll waits on the clock.
  await waitFor(() => assert.equal(clock.countTimers(), 1), {
    signal: t.signal,
  });
  jobs.push('build');
  await clock.tickAsync(1_000);

  assert.equal(await job, 'build');
});
```

- `await clock.tickAsync(ms)` moves the time, and fires each timer that is due, in the order of their times.
- `waitFor(() => assert.equal(clock.countTimers(), 1), { signal: t.signal })` of `@zukhruf/testing/async` waits until the code waits on the clock again. Use it after work that is real, for example a read of a file, before you move the time. Its waits run on real time, so the fake clock does not move them. The wait ends at the limit of the test, `t.signal`. Do not use `t.waitFor` of Node.js: it takes no signal, and `tests/no-own-wait-limit` of `@zukhruf/eslint` reports it in a test (88191b93, `packages/eslint/src/test-files/no-own-wait-limit.test.ts`). See [Waiting](../testing/README.md#waiting).
- `clock.setSystemTime(time)` moves the wall clock and does not move `performance.now()`. A deadline does not move with the wall clock.
- `createClock()` does not replace a global, so tests that run at the same time do not see each other's clock.
- The type of the option is `Clock`. It has only the members that the wait calls: `setTimeout`, `clearTimeout` and `performance.now()`. `globalThis` and `createClock()` both have them.

### Read the wall time from the clock

A library that also reads the wall time, for example the date of a result, takes a `WallClock`. A `WallClock` is a `Clock` that also has `Date.now()`. `globalThis` and `createClock()` both have it. In a test, `clock.setSystemTime(time)` sets the wall time.

```ts
import type { WallClock } from '@zukhruf/async';

function stamp(result: string, clock: WallClock) {
  return { result, date: new Date(clock.Date.now()).toISOString() };
}

stamp('passed', globalThis);
```

The wall time can jump, for example when a time server sets it. `performance.now()` does not jump. Thus a deadline uses `performance.now()`, and never the wall time. On macOS, `performance.now()` and the timers of Node.js count the time of a system sleep; a `timeout` does not, see [Stop a wait after a time](#stop-a-wait-after-a-time).

See [ADR 0005](./docs/adr/0005-a-wait-runs-on-the-clock-that-the-caller-gives.md).

### Let a clock wait for work it cannot see

A clock that a test moves by hand cannot see work in real time, for example in a worker thread. An `AttachableClock` is a `Clock` that also has `attach({ idle })`: the work hands the clock an `idle()`, and the clock asks it before each move, as pg-boss's `TestClock` does. `idle()` resolves once nothing is in flight, `true` if it had to wait. Disposing the handle that `attach` gives removes the target. `isAttachable(clock)` says whether a clock has `attach`; `globalThis` and `createClock()` do not.

```ts
import { type Clock, isAttachable } from '@zukhruf/async';

async function watch(clock: Clock, idle: () => Promise<boolean>) {
  if (isAttachable(clock)) return await clock.attach({ idle });
}
```

The type is pg-boss's `AttachableClock` (types.d.ts:516-527) without the `db` and `schema` of its clock table. The narrowed type keeps the clock's own type, so pg-boss's `Clock | AttachableClock` narrows to pg-boss's `AttachableClock`. See [ADR 0024](./docs/adr/0024-a-clock-that-has-attach-waits-for-the-work-it-cannot-see.md).

## Own work that runs until you stop it, with a background service

A caller starts work that runs until the caller stops it, for example a loop that watches a store. `BackgroundService.start(execute)` runs `execute(signal)` at once. A dispose aborts the signal, and waits for the end of the work. Put the service in the `AsyncDisposableStack` of the program, not in a module variable.

```ts
import { BackgroundService } from '@zukhruf/async';

await using resources = new AsyncDisposableStack();
const watching = resources.use(
  BackgroundService.start((signal) => watchStore({ signal })),
);
watching.ended.catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
```

| Call                                   | What happens                                                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BackgroundService.start(execute)`     | Calls `execute(signal)` in the same step. A sync throw of `execute` is a failure of the work, as in `Future.run`.                                                                |
| `service.ended`                        | A wait on the end: it resolves when the work ends, and rejects with its failure. A failure that nobody reads leaves no unhandled rejection, because a future holds it.           |
| `await service[Symbol.asyncDispose]()` | Aborts the signal with an `AbortError`, then waits for the end. It rejects with the failure of the work, if one came. A second dispose waits for the first.                      |
| The work rejects after the stop        | A rejection whose reason is `signal.reason` is a clean end: `ended` resolves. Each other rejection is a failure, also after the stop.                                            |
| The work fails before the stop         | `ended` rejects. The service does not start the work again: the owner decides what comes next, for example `process.exit(1)`, as `StopHost`, the default of .NET.                |
| The work ignores the signal            | The dispose waits until the work ends. The limit of a shutdown belongs to the owner, for example the signal of `serving.shutdown(signal)` of [`@zukhruf/net`](../net/README.md). |

The service does not acquire anything again. To run work while this process holds a key of [`@zukhruf/mutex`](../mutex/README.md) or leads an election of [`@zukhruf/election`](../election/README.md), and to wait for it again after a loss, use `LeaderSelector` of `@zukhruf/election`, over a `MutexElection` of `@zukhruf/mutex` for a key. It runs its rounds in a background service ([election ADR 0011](../election/docs/adr/0011-a-leader-selector-runs-a-task-each-time-it-wins-a-term-of-a-leader-election.md)).

## Run works with a limit, and stop them all at the first failure, with an error group

A caller runs many works, at most a number of them at once: for example 8 calls to a model, one for each article of a feed. When one work fails, the caller wants the other works to stop, no new work to start, and the failure. Written by hand, this takes N workers on one cursor, an `AbortController` and `Promise.all`, and a copy can forget the stop: after one worker of finetuning's collector failed, the others kept taking jobs (#4540).

An error group does it, after Go's `errgroup` with `WithContext` and `SetLimit`. `ErrGroup.run(options, body)` runs `body(group)`. The body starts works with `group.go(work)`. Each work gets the group's signal.

```ts
import { ErrGroup } from '@zukhruf/async';

const scored: Score[] = [];
await ErrGroup.run({ limit: 8, signal }, async (group) => {
  for await (const article of feed)
    await group.go(async (signal) => {
      scored.push(await score(article, { signal }));
    });
});
```

To get one result for each item, in input order, use `ErrGroup.map`:

```ts
const scores = await ErrGroup.map(
  articles,
  { limit: 8, signal },
  (article, signal) => score(article, { signal }),
);
```

- At most `limit` works run at once. When a place is free, `go` starts the work before it returns, as Go's `errgroup.Go` does. When the group is full, `go` waits until a place is free, so the loop takes the next article only then. `go` resolves when the work started, not when it ended. `map` waits for a free place before it reads the next item, so a full group reads no item ahead.
- The first failure aborts the group's signal, with the failure as its reason. No new work starts: `go` rejects with that reason, so the loop ends.
- The run settles only when the body and every work have settled. Then it rejects with the first failure, as it is.
- When the caller's `signal` aborts, every work sees the abort. The run waits for every work, and then rejects with `signal.reason`. To stop only your wait at once, cancel it: `untilAborted(ErrGroup.run(…), signal)`. The works then go on.
- `group.stop()` ends the group early with no failure, for example when the goal is met. The run resolves once every work has settled.
- A work that rejects with the group's own reason is no failure, as for a background service.
- A work that ignores its signal keeps the run pending until it ends. Give the signal to the I/O of each work.
- The group never waits on time. To limit the run, give the signal of a `timeout`.
- The decisions are [ADR 0020](./docs/adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md), [ADR 0021](./docs/adr/0021-the-first-failure-of-an-error-group-aborts-one-shared-signal-and-the-run-rejects-with-that-failure-as-it-is.md), [ADR 0022](./docs/adr/0022-the-error-group-takes-the-name-of-gos-errgroup-and-ships-map-and-trygo-in-its-first-release.md) and [ADR 0023](./docs/adr/0023-a-go-of-an-error-group-starts-its-work-before-it-returns-when-a-place-is-free-and-no-work-starts-under-an-aborted-signal.md).

| Call                                     | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ErrGroup.run({ limit, signal }, body)`  | Rejects with a `RangeError` for a bad `limit`, and with `signal.reason` when the caller's signal aborted before the call; the body then never runs. Makes the group's signal: `AbortSignal.any([signal, own])`, or the own one when `signal` is `undefined`. Makes a `SemaphoreSlim(limit)`, unless `limit` is `Infinity`. Runs `body(group)` as a work of its own: a sync throw is a throw of the body.                    |
| `group.go(work)`                         | Rejects with the group's reason when the signal aborted. When a permit is free, it starts `work(signal)` before it returns, as `tryGo` does. Else it waits in the line of the semaphore, and leaves the line at the abort. When the abort comes after the permit but before the work starts, the permit goes back, and the work does not start. Then it starts `work(signal)`, and holds the permit until the work settles. |
| `group.tryGo(work)`                      | Starts the work and gives `true` only when a permit is free now and the signal has not aborted. Else it gives `false`.                                                                                                                                                                                                                                                                                                      |
| A work rejects with the group's reason   | No failure.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| A work or the body rejects with an error | When the signal has not aborted, the error aborts it and becomes the group's reason. Else the error is dropped, as Go drops each error after the first. A `Future` holds the failure, so it leaves no unhandled rejection.                                                                                                                                                                                                  |
| `group.stop()`                           | Aborts the signal with an `AbortError`, and remembers that it was a stop. After an abort it changes nothing, so it does not hide a failure or a cancel.                                                                                                                                                                                                                                                                     |
| The run settles                          | After the body and every work settled. It resolves when nothing aborted, or when a stop came first. Else it rejects with the signal's reason: the first failure, the caller's reason, or the body's error.                                                                                                                                                                                                                  |
| `ErrGroup.map(items, options, fn)`       | `run` with a loop over the items, an iterable or an async iterable. It takes a permit before it reads each item, then starts a work that writes `fn(item, signal)`'s result at the index of its item. At the abort the loop ends and closes the source. It resolves with the results.                                                                                                                                       |

### Errors of an error group

| Error                                | When                                                                                                                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RangeError`                         | `limit` is not a positive integer and not `Infinity`: the run and `map` reject with it. A 0 is refused, because Go's `SetLimit(0)` "will prevent any new goroutines". |
| The first failure, as it is          | A work or the body failed first.                                                                                                                                      |
| `signal.reason` of the caller        | The caller's signal aborted first.                                                                                                                                    |
| `Error` (a bug, no class of its own) | `go` (it rejects) or `tryGo` (it throws) after the run settled, as Python raises `RuntimeError("TaskGroup … is finished")`.                                           |

### Why not a package of npm or Node

The probe of the #6930 paper (Node 26.13.1): items 0 to 5, a limit of 3, item 1 fails at 10 ms, and the other items take 100 ms and honour a signal when they get one.

| Candidate                               | What the probe showed                                                                                                                                                                        | Why it does not do the job                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `Readable.map` and `forEach` of Node 26 | `map` kept the order and the limit. The signals of the other items were not aborted 20 ms and 170 ms after the call rejected. `forEach` rejected only after both other items ended.          | It does not stop the other works.                                                                                 |
| `p-limit` 7.3.3                         | `limit.map` rejected at 11 ms. All 6 items started, and the others ran to their end.                                                                                                         | No signal for a work, no stop of new work, no wait.                                                               |
| `p-map` 7.1.1                           | `stopOnError: true` rejected at 12 ms, and the others ran on. `stopOnError: false` waited, and gave an `AggregateError` at 203 ms after all 6 started.                                       | The mapper gets `(element, index)` and no signal. Its docs: "already-started async mappers will continue to run". |
| `p-queue` 10.0.0                        | With a shared controller written by hand, the other works were aborted. With works that ignore the signal, it rejected at once, and `pending` fell to 0 while both still ran.                | It frees a place while the work still runs, so "at most N" does not hold. The group is written around it by hand. |
| `@supercharge/promise-pool` 3.3.0       | By default it collects the errors: all 6 started, and it ended at 205 ms. A `handleError` that throws rejects at 11 ms, and the others run on.                                               | No signal for a work. `pool.stop()` stops only new work.                                                          |
| `async` 3.2.6 `mapLimit`                | Rejected at 12 ms, and the others ran on.                                                                                                                                                    | Callbacks, and no signal.                                                                                         |
| `effect` 4.2.0 `Effect.forEach`         | With `{ concurrency: 3 }`, the other works' signals were aborted at 12-13 ms, and it rejected at 12 ms. With works that ignore the signal, it rejected at 13 ms, and they settled at 103 ms. | It rejects before promise works settle, and each call site needs the Effect runtime.                              |

### Now, later, never

| Now (first release)                                          | Later (when a place needs it)                                                                                              | Never (stays with the consumer or another package)                                              |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `ErrGroup.run({ limit, signal }, body)`                      | A merge of async iterables with a limit, whose works yield values (elt's `interleave`, Kotlin `flatMapMerge(concurrency)`) | Retries: `Backoff` and `poll`                                                                   |
| `group.go(work)`, which waits for a place                    | A limit that changes while works run (p-limit's `concurrency` setter), and one that adapts (#3472)                         | Rate limits and pacing (#5398)                                                                  |
| `group.tryGo(work)`                                          | A group that outlives one call, as a Trio nursery passed around                                                            | Collecting every failure (elt ADR 0037): catch inside the work                                  |
| `group.stop()` and `group.signal`                            |                                                                                                                            | Limits for each key, and priorities (p-queue)                                                   |
| `ErrGroup.map(items, { limit, signal }, fn)`, in input order |                                                                                                                            | Limits across processes (`Semaphore` of `@zukhruf/mutex`), and worker threads (`@zukhruf/pool`) |

## Errors

| Error                                       | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signal.reason`                             | `untilAborted`, `delay`, `acquire` and `run` of a lock, `acquire` of a semaphore, a token bucket or a sliding window, and `wait` of a wait group or a cond reject with it when the signal aborts, also before the call. `poll` rejects with it when the signal aborts during a wait between two attempts. `ErrGroup.run` and `ErrGroup.map` reject with it when the caller's signal aborts, once every work has settled, and at once when it aborted before the call. `watch` of a change watcher does not reject: its loop ends with no error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `DOMException` whose name is `TimeoutError` | The reason of the signal of `timeout` when its time ends. A wait that takes this signal rejects with it. A read of a gauge that takes longer than the `timeout` of a change watcher fails with it, and the outcome of the gauge is `failed`, unless the read rejects with its own error in the turn of the event loop after the abort.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `RangeError`                                | The constructor of `SemaphoreSlim` gets a count of permits that is not a positive integer. The constructor of `TokenBucketRateLimiter` gets a `tokenLimit` or a `tokensPerPeriod` that is not a positive integer, or a `replenishmentPeriod` that is not a positive, finite number of milliseconds (`src/token-bucket-rate-limiter.test.ts`). The constructor of `SlidingWindowRateLimiter` gets a `permitLimit` that is not a positive integer, or a `window` that is not a positive, finite number of milliseconds (`src/sliding-window-rate-limiter.test.ts`). The constructor of `Backoff` gets options out of range, or `duration` gets a count of retries that is not an integer of 0 or more. The constructor of `ChangeWatcher` gets an `interval` or a `timeout`, or the constructor of `Period` gets a period, that is not a positive, finite number of milliseconds (`src/change-watcher.test.ts`). `ErrGroup.run` and `ErrGroup.map` reject with it when `limit` is not a positive integer and not `Infinity` (`src/err-group.test.ts`). |

## The same concepts in other systems

| Concept                      | Other systems                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Future                       | Java [`CompletableFuture`](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/CompletableFuture.html), Scala `Promise` and `Future`, Rust futures. .NET names it `TaskCompletionSource`, and Kotlin `CompletableDeferred` ([ADR 0014](./docs/adr/0014-a-future-keeps-its-failure-as-data-and-only-a-wait-rejects.md))                                                                                                                                                                                                                                                                                                                                                                              |
| Token bucket                 | .NET [`TokenBucketRateLimiter`](https://github.com/dotnet/runtime/blob/main/src/libraries/System.Threading.RateLimiting/src/System/Threading/RateLimiting/TokenBucketRateLimiter.cs) (`TokenLimit`, `TokensPerPeriod`, `ReplenishmentPeriod`); Go [`rate.Limiter`](https://github.com/golang/time/blob/master/rate/rate.go) (`Wait`, `Allow`) ([ADR 0025](./docs/adr/0025-a-token-bucket-rate-limiter-spends-a-token-per-acquire-and-grants-in-order.md))                                                                                                                                                                                                                                                                         |
| Sliding window               | .NET [`SlidingWindowRateLimiter`](https://github.com/dotnet/runtime/blob/main/src/libraries/System.Threading.RateLimiting/src/System/Threading/RateLimiting/SlidingWindowRateLimiter.cs) (`PermitLimit`, `Window`; segmented, so approximate); p-queue `strict` (an exact sliding log) ([ADR 0026](./docs/adr/0026-a-sliding-window-rate-limiter-keeps-the-times-of-the-last-grants-and-grants-in-order.md))                                                                                                                                                                                                                                                                                                                      |
| Wait group                   | Go [`sync.WaitGroup`](https://pkg.go.dev/sync#WaitGroup). Java `CountDownLatch` and .NET `CountdownEvent` cannot count up after zero ([ADR 0015](./docs/adr/0015-a-wait-group-counts-disposable-tokens-and-may-count-up-again-after-zero.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Token                        | `TaskTrackerToken` of tokio_util ([ADR 0015](./docs/adr/0015-a-wait-group-counts-disposable-tokens-and-may-count-up-again-after-zero.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Cond                         | Go [`sync.Cond`](https://pkg.go.dev/sync#Cond), without its lock. tokio `Notify` keeps a permit for a later wait, and Python `asyncio.Condition` and Java `Condition` hold a lock ([ADR 0016](./docs/adr/0016-a-cond-wakes-the-waits-that-started-before-a-broadcast-and-keeps-nothing-for-a-later-wait.md))                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Ref count                    | `uv_ref` and `uv_unref` of libuv (`src/uv-common.h`), a flag and not a count; `Control#refCounted` and `#unrefCounted` of Node.js for the IPC channel of a child process (`lib/internal/child_process.js`) ([ADR 0017](./docs/adr/0017-a-ref-count-holds-a-handle-ref-d-while-work-holds-a-token.md))                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Jitter                       | The ratio jitter of [cenkalti/backoff](https://github.com/cenkalti/backoff) and of the [gRPC connection backoff](https://github.com/grpc/grpc/blob/master/doc/connection-backoff.md); the full and the equal jitter of [AWS, "Exponential Backoff And Jitter"](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) ([ADR 0011](./docs/adr/0011-a-back-off-gives-the-wait-before-a-retry-and-keeps-no-state.md))                                                                                                                                                                                                                                                                                            |
| Timeout                      | [`AbortSignal.timeout`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static), on the real clock only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Error of a read at a timeout | Go `net/http` adds the step to the error of the deadline: "context deadline exceeded (Client.Timeout exceeded while awaiting headers)"; undici gives `ConnectTimeoutError`, `HeadersTimeoutError` and `BodyTimeoutError` ([ADR 0019](./docs/adr/0019-at-the-timeout-of-a-check-a-read-that-rejects-within-one-turn-of-the-event-loop-fails-with-its-own-error.md))                                                                                                                                                                                                                                                                                                                                                                |
| Delay                        | `setTimeout` of [`node:timers/promises`](https://nodejs.org/api/timers.html), on the real clock only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Clock                        | [`TimeProvider`](https://learn.microsoft.com/en-us/dotnet/api/system.timeprovider) of .NET                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Target gauge                 | Go's comma-ok form with an error beside it: [`GetByKey(key) (item, exists, err)`](https://github.com/kubernetes/client-go/blob/master/tools/cache/store.go) of client-go; the `myexporter_up` metric of a [Prometheus exporter](https://prometheus.io/docs/instrumenting/writing_exporters/#failed-scrapes); a [Kubernetes probe](https://github.com/kubernetes/kubernetes/blob/master/pkg/probe/probe.go), whose `failure` is a result and not an error ([ADR 0027](./docs/adr/0027-a-gauge-of-a-target-reads-undefined-when-its-target-is-unavailable.md))                                                                                                                                                                      |
| Error group                  | Go [`errgroup`](https://github.com/golang/sync/blob/master/errgroup/errgroup.go) (`WithContext`, `SetLimit`, `Go`, `TryGo`, `Wait`); Python [`asyncio.TaskGroup`](https://github.com/python/cpython/blob/main/Lib/asyncio/taskgroups.py); the Trio nursery ([`_run.py`](https://github.com/python-trio/trio/blob/main/src/trio/_core/_run.py)); Kotlin [`coroutineScope`](https://github.com/Kotlin/kotlinx.coroutines/blob/master/kotlinx-coroutines-core/common/src/CoroutineScope.kt); Java [`StructuredTaskScope`](https://openjdk.org/jeps/505) (JDK 25). Each waits for every work before the group ends ([ADR 0020](./docs/adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md)) |
| Map of an error group        | .NET [`Parallel.ForEachAsync`](https://github.com/dotnet/runtime/blob/main/src/libraries/System.Threading.Tasks.Parallel/src/System/Threading/Tasks/Parallel.ForEachAsync.cs) with `MaxDegreeOfParallelism`, which gives no results; `Readable.map` of Node, p-map and `Effect.forEach`, which give them in input order ([ADR 0022](./docs/adr/0022-the-error-group-takes-the-name-of-gos-errgroup-and-ships-map-and-trygo-in-its-first-release.md))                                                                                                                                                                                                                                                                              |
| Stop of an error group       | Python 3.15 `TaskGroup.cancel()`, Trio `nursery.cancel_scope.cancel()` ([ADR 0020](./docs/adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Background service           | .NET [`BackgroundService`](https://github.com/dotnet/runtime/blob/main/src/libraries/Microsoft.Extensions.Hosting.Abstractions/src/BackgroundService.cs) (`ExecuteAsync(stoppingToken)`, `StopAsync`, `ExecuteTask`), Go `errgroup` with `context.WithCancel`, Kotlin `Job.cancelAndJoin` ([ADR 0018](./docs/adr/0018-work-that-a-caller-owns-runs-as-a-background-service-that-a-dispose-stops-and-waits-for.md))                                                                                                                                                                                                                                                                                                                |

## API

```ts
function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T>;

class Latch<T = void> {
  open(value: T extends PromiseLike<unknown> ? never : T): void;
  wait(): Promise<T>;
}

class Future<T> {
  static run<T>(work: () => Promise<T>): Future<T>;
  resolve(value: T extends PromiseLike<unknown> ? never : T): void;
  reject(reason: unknown): void;
  wait(): Promise<T>;
}

interface AcquireOptions {
  signal: AbortSignal | undefined;
}

class Lock {
  acquire(options: AcquireOptions): Promise<Disposable>;
  tryAcquire(): Disposable | undefined;
  run<T>(work: () => Promise<T>, options: AcquireOptions): Promise<T>;
}

// A semaphore, a token bucket and a sliding window are each one; a caller
// that takes a RateLimiter takes any of them.
type RateLimiter = {
  acquire(options: AcquireOptions): Promise<Disposable>;
};

class SemaphoreSlim implements RateLimiter {
  constructor(permits: number); // RangeError: not a positive integer
  acquire(options: AcquireOptions): Promise<Disposable>;
  tryAcquire(): Disposable | undefined;
}

interface TokenBucketRateLimiterOptions {
  tokenLimit: number; // a positive integer; the bucket starts full
  tokensPerPeriod: number; // a positive integer
  replenishmentPeriod: number; // milliseconds, positive and finite
  clock: Clock;
}

class TokenBucketRateLimiter implements RateLimiter {
  constructor(options: TokenBucketRateLimiterOptions); // RangeError: options out of range
  acquire(options: AcquireOptions): Promise<Disposable>; // the dispose does nothing
  tryAcquire(): Disposable | undefined;
}

interface SlidingWindowRateLimiterOptions {
  permitLimit: number; // a positive integer: the most acquires that any window lets through
  window: number; // milliseconds, positive and finite
  clock: Clock;
}

class SlidingWindowRateLimiter implements RateLimiter {
  constructor(options: SlidingWindowRateLimiterOptions); // RangeError: options out of range
  acquire(options: AcquireOptions): Promise<Disposable>; // the dispose does nothing
  tryAcquire(): Disposable | undefined;
}

interface WaitOptions {
  signal: AbortSignal | undefined;
}

class WaitGroup {
  add(): Disposable;
  wait(options: WaitOptions): Promise<void>;
}

class Cond {
  wait(options: WaitOptions): Promise<void>;
  broadcast(): void;
}

interface Referable {
  ref(): unknown;
  unref(): unknown;
}

class RefCount {
  constructor(handle: Referable);
  hold(): Disposable;
}

class IdleHandle implements Referable {
  ref(): void;
  unref(): void;
}

interface Clock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
  performance: { now(): number };
}

interface WallClock extends Clock {
  Date: { now(): number };
}

interface AttachableClock extends Clock {
  attach(target: { idle?: () => Promise<boolean> }): Promise<AsyncDisposable>;
}

function isAttachable<C extends object>(
  clock: C,
): clock is C & Pick<AttachableClock, 'attach'>;

interface DelayOptions {
  clock: Clock;
  signal: AbortSignal | undefined;
  ref?: boolean | undefined;
}

function delay(ms: number, options: DelayOptions): Promise<void>;

interface TimeoutOptions {
  clock: Clock;
  ref?: boolean | undefined;
}

interface Timeout extends Disposable {
  readonly signal: AbortSignal; // aborts with a DOMException named TimeoutError
}

function timeout(ms: number, options: TimeoutOptions): Timeout;

interface PollOptions {
  interval: number;
  signal: AbortSignal | undefined;
  clock: Clock;
  deadline?: number | undefined; // a clock.performance.now() time
  ref?: boolean;
}

function poll<T>(
  attempt: () => Promise<T | undefined>,
  options: PollOptions & { deadline: number },
): Promise<T | undefined>;
function poll<T>(
  attempt: () => Promise<T | undefined>,
  options: PollOptions & { deadline?: undefined },
): Promise<T>;

type Jitter =
  | { kind: 'none' }
  | { kind: 'ratio'; ratio: number }
  | { kind: 'full' }
  | { kind: 'equal' };

interface BackoffOptions {
  initial: number;
  multiplier: number;
  max: number;
  jitter: Jitter;
  random?: (() => number) | undefined; // default Math.random
}

class Backoff {
  constructor(options: BackoffOptions); // RangeError: an option out of range
  duration(retries: number): number; // RangeError: not an integer of 0 or more
}

type Primitive = string | number | bigint | boolean | null | undefined;
type Value = Primitive | readonly Value[];

interface Check {
  readonly watchStarted: number;
  readonly now: number;
  readonly signal: AbortSignal;
} // exported as a type: the change watcher makes each check

abstract class Gauge<V extends Value = Value> {
  value(check: Check): Promise<V>;
  protected abstract read(check: Check): Promise<V>;
}

type Sample = Exclude<Primitive, undefined>;

abstract class Collector<K> {
  protected abstract collect(check: Check): Promise<ReadonlyMap<K, Sample>>;
  gauge(key: K): Gauge<Primitive>;
}

class Group extends Gauge<readonly Value[]> {
  constructor(members: readonly Gauge[]);
}

// Its value is undefined when readTarget throws an error that unavailable accepts
abstract class TargetGauge<V extends Exclude<Value, undefined>> extends Gauge<
  V | undefined
> {
  protected abstract readTarget(check: Check): Promise<V>;
  protected abstract unavailable(error: unknown): boolean;
  protected read(check: Check): Promise<V | undefined>;
}

class Period extends Gauge<number> {
  constructor(ms: number); // RangeError: not a positive, finite number
}

type Outcome =
  | { readonly state: 'changed' }
  | { readonly state: 'unchanged' }
  | { readonly state: 'failed'; readonly error: unknown };

interface ChangeWatcherOptions {
  interval: number;
  timeout: number;
  clock: WallClock;
}

class ChangeWatcher<G extends Gauge> {
  constructor(gauges: Iterable<G>, options: ChangeWatcherOptions); // RangeError: interval or timeout not a positive, finite number
  watch(
    signal: AbortSignal,
  ): AsyncGenerator<ReadonlyMap<G, Outcome>, void, undefined>;
}

class BackgroundService implements AsyncDisposable {
  static start(
    execute: (signal: AbortSignal) => Promise<void>,
  ): BackgroundService;
  get ended(): Promise<void>; // rejects with the failure of the work; an end by the stop is no failure
  [Symbol.asyncDispose](): Promise<void>; // aborts, waits for the end, rejects with the failure
}

interface ErrGroupOptions {
  limit: number; // a positive integer, or Infinity for no limit; else RangeError
  signal: AbortSignal | undefined; // its abort aborts the group with its reason
}

class ErrGroup {
  private constructor();
  static run(
    options: ErrGroupOptions,
    body: (group: ErrGroup) => Promise<void>,
  ): Promise<void>; // settles when the body and every work settled; rejects with the first failure or signal.reason
  static map<I, T>(
    items: Iterable<I> | AsyncIterable<I>,
    options: ErrGroupOptions,
    fn: (item: I, signal: AbortSignal) => Promise<T>,
  ): Promise<T[]>; // the results in input order; the rules of run
  get signal(): AbortSignal; // aborts on the first failure, the caller's abort, a throw of the body, or stop()
  go(work: (signal: AbortSignal) => Promise<void>): Promise<void>; // starts the work before it returns when a place is free, else waits for one; resolves when the work started; rejects with the group's reason after the abort, and with an Error after the run settled
  tryGo(work: (signal: AbortSignal) => Promise<void>): boolean; // starts the work only when a place is free now and the group was not aborted
  stop(): void; // ends the group early with no failure
}
```

## Documentation

**Recipes**

- [Fetch many items with a limit, and stop them all at the first failure](./docs/recipes/fetch-many-items-with-a-limit-and-stop-them-all-at-the-first-failure.md)
- [Keep the writes to one file in order](./docs/recipes/keep-the-writes-to-one-file-in-order.md)
- [Wait for the work in flight before shutdown](./docs/recipes/wait-for-the-work-in-flight-before-shutdown.md)

**Decisions**

- [ADR 0001](./docs/adr/0001-a-wait-listens-for-the-abort-through-addabortlistener.md): a wait listens for the abort through `addAbortListener`.
- [ADR 0002](./docs/adr/0002-a-latch-carries-a-value-never-a-failure.md): a latch carries a value, never a failure.
- [ADR 0003](./docs/adr/0003-the-election-and-the-file-lock-stores-poll-through-one-function.md): the election and the file lock stores poll through one function.
- [ADR 0004](./docs/adr/0004-a-change-watcher-yields-each-check-with-the-keys-that-changed.md): a change watcher yields each check with the keys that changed.
- [ADR 0005](./docs/adr/0005-a-wait-runs-on-the-clock-that-the-caller-gives.md): a wait runs on the clock that the caller gives.
- [ADR 0006](./docs/adr/0006-a-timeout-is-a-signal-on-the-clock-that-the-caller-gives.md): a timeout is a signal on the clock that the caller gives.
- [ADR 0007](./docs/adr/0007-a-check-is-one-read-that-gives-the-value-of-each-key.md): a check is one read that gives the value of each key (superseded by ADR 0008).
- [ADR 0008](./docs/adr/0008-a-change-watcher-reads-gauges.md): a change watcher reads gauges.
- [ADR 0009](./docs/adr/0009-a-wait-longer-than-one-timer-runs-on-a-chain-of-timers.md): a wait longer than one timer runs on a chain of timers.
- [ADR 0010](./docs/adr/0010-a-timeout-counts-its-time-in-parts.md): a timeout counts its time in parts.
- [ADR 0011](./docs/adr/0011-a-back-off-gives-the-wait-before-a-retry-and-keeps-no-state.md): a back-off gives the wait before a retry and keeps no state.
- [ADR 0012](./docs/adr/0012-a-timeout-keeps-the-process-alive-only-when-the-caller-says-so.md): a timeout keeps the process alive only when the caller says so.
- [ADR 0013](./docs/adr/0013-a-lock-is-a-semaphore-of-one-that-grants-in-order-and-a-cancel-leaves-the-line.md): a lock is a semaphore of one that grants in order, and a cancel leaves the line.
- [ADR 0014](./docs/adr/0014-a-future-keeps-its-failure-as-data-and-only-a-wait-rejects.md): a future keeps its failure as data, and only a wait rejects.
- [ADR 0015](./docs/adr/0015-a-wait-group-counts-disposable-tokens-and-may-count-up-again-after-zero.md): a wait group counts disposable tokens, and may count up again after zero.
- [ADR 0016](./docs/adr/0016-a-cond-wakes-the-waits-that-started-before-a-broadcast-and-keeps-nothing-for-a-later-wait.md): a cond wakes the waits that started before a broadcast, and keeps nothing for a later wait.
- [ADR 0017](./docs/adr/0017-a-ref-count-holds-a-handle-ref-d-while-work-holds-a-token.md): a ref count holds a handle ref'd while work holds a token.
- [ADR 0018](./docs/adr/0018-work-that-a-caller-owns-runs-as-a-background-service-that-a-dispose-stops-and-waits-for.md): work that a caller owns runs as a background service that a dispose stops and waits for.
- [ADR 0019](./docs/adr/0019-at-the-timeout-of-a-check-a-read-that-rejects-within-one-turn-of-the-event-loop-fails-with-its-own-error.md): at the timeout of a check, a read that rejects within one turn of the event loop fails with its own error.
- [ADR 0020](./docs/adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md): an error group runs inside one call that settles only when every work has settled (superseded in part by ADR 0023).
- [ADR 0021](./docs/adr/0021-the-first-failure-of-an-error-group-aborts-one-shared-signal-and-the-run-rejects-with-that-failure-as-it-is.md): the first failure of an error group aborts one shared signal, and the run rejects with that failure as it is.
- [ADR 0022](./docs/adr/0022-the-error-group-takes-the-name-of-gos-errgroup-and-ships-map-and-trygo-in-its-first-release.md): the error group takes the name of Go's errgroup, and ships map and tryGo in its first release.
- [ADR 0023](./docs/adr/0023-a-go-of-an-error-group-starts-its-work-before-it-returns-when-a-place-is-free-and-no-work-starts-under-an-aborted-signal.md): a go of an error group starts its work before it returns when a place is free, and no work starts under an aborted signal.
- [ADR 0024](./docs/adr/0024-a-clock-that-has-attach-waits-for-the-work-it-cannot-see.md): a clock that has attach waits for the work it cannot see.
- [ADR 0025](./docs/adr/0025-a-token-bucket-rate-limiter-spends-a-token-per-acquire-and-grants-in-order.md): a token bucket rate limiter spends a token per acquire and grants in order.
- [ADR 0026](./docs/adr/0026-a-sliding-window-rate-limiter-keeps-the-times-of-the-last-grants-and-grants-in-order.md): a sliding window rate limiter keeps the times of the last grants and grants in order.
- [ADR 0027](./docs/adr/0027-a-gauge-of-a-target-reads-undefined-when-its-target-is-unavailable.md): a gauge of a target reads `undefined` when its target is unavailable.
