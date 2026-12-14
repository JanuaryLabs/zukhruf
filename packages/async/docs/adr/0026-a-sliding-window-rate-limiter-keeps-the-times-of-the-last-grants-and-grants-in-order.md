# A sliding window rate limiter keeps the times of the last grants and grants in order

Status: Accepted 2026-12-14 (backlog #8282).

Decision-makers: Ezz, who approved the API on 2026-12-14: the name and option names of .NET, the required clock, an exact log and no segments, no `retryAfter`, no weighted acquire. The zukhruf session that built it, for the ring of grant times, the forget of a cancelled grant and the tests.

Meddit's `PacedGateway` paces NCBI E-utilities (3 requests a second, 10 with a key) and Crossref's polite pool (3 a second for filter queries). Both APIs state their limit as "at most N requests in a period", and each server counts on its own clock, so the client must keep every window of one period under N, wherever the window starts. Meddit used p-queue `{ intervalCap: N, interval: 1000, strict: true }`, which reads `Date.now` and not a given clock. Meddit #8254 tried to move it onto `TokenBucketRateLimiter` ([ADR 0025](./0025-a-token-bucket-rate-limiter-spends-a-token-per-acquire-and-grants-in-order.md)). A probe on `@sinonjs/fake-timers` measured the most starts in a sliding second: 2N for a bucket of N per 1000 ms, N + 1 for a bucket of 1 per `ceil(1000 / N)` ms, and N only at N - 1 a second for a bucket of 1 per `1000 / (N - 1)` ms. The bucket adds its tokens on a grid of whole periods, so N tokens spent just before a boundary and N more at it fall into one sliding window. Any bucket with a burst of at least 1 and a rate of N a period lets more than N into some window. The bound needs the times of the last N grants.

The leaders, read from their source on 2026-12-14:

- .NET `System.Threading.RateLimiting.SlidingWindowRateLimiter` takes `PermitLimit`, `Window` and `SegmentsPerWindow`. It keeps one count for each segment of `Window / SegmentsPerWindow`, and a `Timer` moves the window on one segment each segment for the life of the limiter (`SlidingWindowRateLimiter.cs:89-100`, `:366-377`). A permit comes back at a segment boundary, up to one segment earlier than one window after its grant. Its `TryAcquire` does not grant while the queue holds a caller (`:301`), and its lease has no dispose of its own (`:495-520`).
- p-queue 10.0.0 `strict: true` is an exact sliding log: it keeps the start time of each task, drops a time once it is `interval` old (`now - tick >= interval`), sets one timeout for the moment the oldest leaves the window, and pops the time of a start that did not happen (`dist/index.js:209-296`). Its docs: "no more than `intervalCap` tasks start in any period of length `interval`". ADR 0025 said that p-queue "has a fixed-window `interval` and `intervalCap`"; that is its default only.
- p-throttle 8.1.1 `strict: true` keeps the last `limit` times too, but reserves a future time at the call, with one timer for each waiting call (`index.js:134-175`).
- Go `golang.org/x/time/rate` has no sliding window: `Limiter` is a token bucket, and `Sometimes` is for logging.
- @upstash/ratelimit 2.2.4 `slidingWindow` is a weighted estimate over two fixed windows; rate-limiter-flexible 11.7.1 in memory is a fixed window; `limiter` 4.1.0 is a token bucket; Bottleneck 2.19.5, last published in 2019, has a fixed spacing and a reservoir on a timer grid.

A simulation of .NET's segments on the arrival patterns of the meddit probe (`~/.claude/scratch/research/sliding-window-8282/sim.mjs`, its output in `sim.out`) gave 2N in one sliding window for every segment count tried, 1, 2, 4, 10 and 100, for N of 1, 3 and 10, on an edge burst and on the worst of 200 seeded patterns. The sliding log gave N, with the same throughput. A segmented window bounds only the windows of length `Window × (S - 1) / S`.

## Decision

This package exports `SlidingWindowRateLimiter`:

```ts
interface SlidingWindowRateLimiterOptions {
  permitLimit: number;
  window: number;
  clock: Clock;
}

class SlidingWindowRateLimiter implements RateLimiter {
  constructor(options: SlidingWindowRateLimiterOptions);
  acquire({ signal }: AcquireOptions): Promise<Disposable>;
  tryAcquire(): Disposable | undefined;
}
```

- **The class and the options take the names of .NET**, in camelCase, as ADR 0025 did for the bucket. The README says that this window is exact and .NET's is not: an exact log is the limit of .NET's algorithm as the segments shrink to nothing, so the name says the same thing.
- **The window is an exact sliding log of the last `permitLimit` grants.** The limiter keeps a ring of `permitLimit` times on the clock. A caller goes through when the oldest of them is at least `window` old, the same `>=` as p-queue, and its grant writes the time over the oldest, which has already left the window. A place that no grant holds is `-Infinity`. Any window of `window` ms thus holds at most `permitLimit` grants, wherever it starts.
- **The time of a grant is the time on the clock when the limiter grants**, not the time a timer was due. A timer that fires late delays the grant but never breaks the bound.
- **An acquire waits in a line, as for the bucket.** The line grants in order ([ADR 0013](./0013-a-lock-is-a-semaphore-of-one-that-grants-in-order-and-a-cancel-leaves-the-line.md)), and `tryAcquire` grants only when a place is free and nobody waits.
- **A cancel follows the rules of ADR 0013.** A signal that aborted before the call rejects with its reason, also when a place is free, and takes no place. A caller that cancels while it waits leaves the line. When the turn comes in the same step as the cancel, the limiter forgets that grant: the grants older than it move up one place in the ring, the oldest place becomes free, and the next caller in the line, or the next caller to come, gets it at once. The limiter forgets the cancelled grant itself, not the newest one, because a late event loop can give a later grant, at a later time, in the same step (p-queue pops the newest, `#rollbackIntervalSlot`, because it rolls back at once).
- **The grant is a `Disposable` whose dispose does nothing**, as for the bucket and as .NET's lease, so the limiter is a `RateLimiter`.
- **One timer, set only while a caller waits**, for the moment the oldest grant leaves the window. When it fires, the limiter grants to the line while places are free, then sets the next timer or none. A limiter that nobody waits on keeps no timer.
- **The timer keeps the process alive while a caller waits**, as for the bucket (ADR 0025, after [ADR 0012](./0012-a-timeout-keeps-the-process-alive-only-when-the-caller-says-so.md)).
- **A window longer than one timer runs on a chain of timers** ([ADR 0009](./0009-a-wait-longer-than-one-timer-runs-on-a-chain-of-timers.md)): a timer that ends early grants nothing and sets the next.
- **The clock is required** ([ADR 0005](./0005-a-wait-runs-on-the-clock-that-the-caller-gives.md)).
- The constructor throws a `RangeError` when `permitLimit` is not a positive integer, or when `window` is not a positive, finite number of milliseconds.

## Considered Options

- **Segments, as .NET's `SegmentsPerWindow`.** They hold S counters instead of N times, which matters only for a very large N, and they let 2N into one sliding window for every S simulated. They would also need a timer each segment for the life of the limiter, or a lazy count of segments. Rejected: they break the bound that is the reason for the class.
- **An option of `TokenBucketRateLimiter`, such as `exact: true`.** #8282 asked whether one fits. The bucket keeps one count and one time; the window keeps N times. With the flag set, `tokensPerPeriod` and `tokenLimit` would be meaningless or could disagree with `permitLimit`. .NET keeps the two as separate classes too.
- **A spacing of `window / permitLimit`** (a leaky bucket, Bottleneck's `minTime`). It holds the bound, but sends no burst after an idle time, which ADR 0025 rejected for the bucket: NCBI's first 3 requests would take 667 ms instead of 0.
- **Reserving a future time at the call**, as p-throttle `strict` and Go's reservations do. It needs a timer for each waiter, against the one timer of ADR 0025.
- **`retryAfter` on a failed `tryAcquire`**, as .NET's lease metadata `RetryAfter`. No caller needs it, and the bucket has none.
- **A weighted acquire** (`acquire(n)`, .NET's `AcquireAsync(permitCount)`). No caller needs it, as for the bucket.
- **A queue limit and a choice of order** (.NET's `QueueLimit` and `QueueProcessingOrder`): a caller limits its wait with a signal, and the line is first come first (ADR 0013, ADR 0025).
- **Keeping p-queue**: it reads `Date.now` and not the given clock (ADR 0005), and it is not a `RateLimiter`.

## Consequences

- `SlidingWindowRateLimiter`, `SlidingWindowRateLimiterOptions` and the term sliding window are new in this package (see [CONTEXT.md](../../CONTEXT.md)). The README's "Sliding window or token bucket" table says which to pick.
- Meddit's `PacedGateway` can drop p-queue: a `SemaphoreSlim` for the requests in flight, then a `SlidingWindowRateLimiter` for the starts, on the gateway's clock (meddit's own item, after #8282).
- The limiter holds `permitLimit` numbers, 8 bytes each, whatever the traffic.
- The line of waiters and its cancel rules are one module, `src/wait-line.ts`, which `SemaphoreSlim`, `TokenBucketRateLimiter` and this limiter use (ADR 0013); the window's turn carries the time of its grant. The one lazy timer of `#schedule` stays a copy in the two rate limiters, recorded in [docs/copied-code.md](../copied-code.md).

## Confirmation

- `src/sliding-window-rate-limiter.test.ts` runs each rule on `createClock()` of `@sinonjs/fake-timers`: a new limiter grants `permitLimit` acquires at once and the next one waits; a waiter gets its place exactly one window after the oldest grant; no window of any start holds more than `permitLimit` grants, for `permitLimit` 1, 3 and 10 and the arrival patterns of the meddit probe (a burst 1 ms before a whole second, 20N callers at once, and three seeded clustered patterns); callers that keep coming go at the full rate of `permitLimit` a window; the waiters get their places in order; a cancel leaves the line; a cancel in the step of the turn passes the place on, frees it for a later `tryAcquire`, forgets its own grant and not a later one, and keeps the older grants in order; an abort before the call takes no place; `tryAcquire` gives nothing while a caller waits, also with a late timer; a grant from a late timer counts from the moment it was given; late timers keep every window at `permitLimit`; a window longer than one timer waits its full time on a few timers; no timer is left before a wait, after a grant and after a cancel; bad options throw a `RangeError`. Two tests run the limiter on `globalThis` in a child process: a process whose only waiter cancelled ends at once, and a process whose only work is a waiter stays alive until it gets its place.
- The mutation script of the write-test skill ran 25 mutants of `src/sliding-window-rate-limiter.ts` on 2026-12-14, each against the test that names its break, and all 25 were caught.
- The sources of the leaders: .NET `SlidingWindowRateLimiter.cs` and `SlidingWindowRateLimiterOptions.cs` (dotnet/runtime main at 8375faf), p-queue 10.0.0 `dist/index.js` and `dist/options.d.ts`, p-throttle 8.1.1 `index.js`, and Go `rate/rate.go` (golang/time master), at the lines above.
