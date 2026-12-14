# A token bucket rate limiter spends a token per acquire and grants in order

Status: Accepted 2026-12-14 (backlog #8205, step W3.1).

Decision-makers: Ezz, who approved the API on 2026-12-14 and chose the option names of .NET over those of Go; the zukhruf session that built W3.1, for the lazy count of the tokens, the one timer and the tests. The coordinating session corrected the sketch's optional clock to a required one, from [ADR 0005](./0005-a-wait-runs-on-the-clock-that-the-caller-gives.md) and [root ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md).

`@zukhruf/model-middleware` limits the calls to a model provider (#8205). Some providers limit the number of calls at the same time, and `SemaphoreSlim` covers that. Others limit the calls in a time, such as 60 requests a minute with a burst, and nothing in this package covered that. A rate limit is a fact about waiting, not about models, so it belongs here, beside `SemaphoreSlim`. A search on 2026-12-14 found no token bucket in the `@zukhruf/*` packages. Of the installed npm packages, `p-queue` (a dependency of `@zukhruf/pool`) has a fixed-window `interval` and `intervalCap`, not a bucket, and gives no `Disposable`; `express-rate-limit` is HTTP middleware.

The two leaders are token buckets:

- .NET `System.Threading.RateLimiting.TokenBucketRateLimiter` takes `TokenLimit`, `TokensPerPeriod` and `ReplenishmentPeriod`. The bucket starts full (`TokenBucketRateLimiter.cs:79`). With `AutoReplenishment`, the default, a `Timer` runs each period for the life of the limiter (`:84-87`) and adds `TokensPerPeriod`, capped at `TokenLimit` (`:314`). Its queue is granted oldest first by default, and a lease does not jump a queue (`:240-249`). The lease of a token bucket, `TokenBucketLease` (`:433`), has no dispose of its own: a token is not given back.
- Go `golang.org/x/time/rate.Limiter` is a bucket of `burst` tokens that starts full and fills at `limit` tokens a second. It counts the tokens from the elapsed time when a caller asks (`advance`, `rate.go:387-401`), so it runs no timer. `Wait` waits for one token or until its context is cancelled (`:233`, `:253-296`). Each wait reserves its token when it starts, so the waits are granted in the order of their calls, and a cancel gives the token back (`Reservation.CancelAt`, `:169-204`).

## Decision

This package exports `TokenBucketRateLimiter`:

```ts
interface TokenBucketRateLimiterOptions {
  tokenLimit: number;
  tokensPerPeriod: number;
  replenishmentPeriod: number;
  clock: Clock;
}

class TokenBucketRateLimiter {
  constructor(options: TokenBucketRateLimiterOptions);
  acquire({ signal }: AcquireOptions): Promise<Disposable>;
  tryAcquire(): Disposable | undefined;
}
```

- **The options take the names of .NET.** The bucket holds at most `tokenLimit` tokens and starts full. Each `replenishmentPeriod` milliseconds adds `tokensPerPeriod` tokens, up to `tokenLimit`.
- **An acquire spends one token, and waits as Go's `Wait` does.** A caller that finds no token waits in a line until a period gives it one, or until its signal aborts. The line grants in order, as `SemaphoreSlim` and `Lock` do ([ADR 0013](./0013-a-lock-is-a-semaphore-of-one-that-grants-in-order-and-a-cancel-leaves-the-line.md)). `tryAcquire` spends a token only when one is free and nobody waits.
- **A cancel leaves the line and takes no token**, with the rules of ADR 0013: a signal that aborted before the call rejects with its reason, also when a token is free; a turn that comes in the same step as the cancel passes the token on to the next waiter.
- **The token is a `Disposable` whose dispose does nothing**, as the lease of .NET's token bucket. A token bucket and a semaphore thus fit one `acquire({ signal }): Promise<Disposable>`, so that one rate limiter type of `@zukhruf/model-middleware` takes either.
- **The tokens are counted from the clock when a caller asks, as Go does, in whole periods, as .NET adds them.** The bucket keeps the time of the last period it counted. One timer, set only while a caller waits, runs to the end of the period and gives its tokens to the line. Once the line is empty, the timer is cleared. A bucket that nobody waits on runs no timer.
- **The timer keeps the process alive while a caller waits**, as a wait of `delay` does. A caller that waits for a token has work to do after it. The rule of [ADR 0012](./0012-a-timeout-keeps-the-process-alive-only-when-the-caller-says-so.md) is for a signal that limits other work; a token bucket gives no signal.
- **A period longer than one timer runs on a chain of timers** ([ADR 0009](./0009-a-wait-longer-than-one-timer-runs-on-a-chain-of-timers.md)). A timer holds at most 2^31-1 ms; a timer that ends before the period counts no period and sets the next.
- **The clock is required** ([ADR 0005](./0005-a-wait-runs-on-the-clock-that-the-caller-gives.md)). An app gives `globalThis`.
- The constructor throws a `RangeError` when `tokenLimit` or `tokensPerPeriod` is not a positive integer, or when `replenishmentPeriod` is not a positive, finite number of milliseconds.

## Considered Options

- **The names of Go: `limit` in tokens a second and `burst`.** Ezz chose the names of .NET. A rate in tokens a second hides the period: 60 a minute is `limit: 1`, and 1 an hour is `limit: 1 / 3600`. `tokensPerPeriod` and `replenishmentPeriod` say both, in integers and milliseconds.
- **A refund on dispose.** A token is the right to send one request, and a request that was sent is spent, also when it failed. A refund would let a caller that disposes early send more than the rate. .NET gives no refund either.
- **A leaky bucket**, which lets callers out at a fixed pace. It allows no burst after an idle time, and the providers' limits allow one: a token bucket that starts full sends `tokenLimit` calls at once.
- **A timer for each period for the life of the limiter**, as .NET's `AutoReplenishment` does. A bucket that nobody waits on would wake the event loop each period, and the timer would need a dispose to stop it. The lazy count needs neither.
- **Continuous refill, as Go's `advance` does, with fractional tokens.** A caller of `tokensPerPeriod: 10, replenishmentPeriod: 60_000` reads "10 tokens each minute", not one token each 6 s. Whole periods keep that meaning, and the token count stays an integer.
- **A queue limit, as .NET's `QueueLimit`.** The line has no limit: a caller limits its wait with a signal, as for a semaphore, for example the signal of `timeout`.
- **An optional clock with `globalThis` as the default**: rejected by ADR 0005.

## Consequences

- `TokenBucketRateLimiter`, `TokenBucketRateLimiterOptions` and the term token bucket are new in this package (see [CONTEXT.md](../../CONTEXT.md)). `AcquireOptions` is the one of `SemaphoreSlim`.
- `@zukhruf/model-middleware` can take a `TokenBucketRateLimiter` or a `SemaphoreSlim` as its rate limiter (#8205, the next step of W3).
- An acquire spends one token. There is no acquire of many tokens, as .NET's `AcquireAsync(permitCount)` and Go's `WaitN` have; no caller needs it yet.
- A timer that fires late, on a busy event loop, delays the grant, but not the count: the tokens of a period are counted from the clock, and `tryAcquire` does not take them before the line.

## Confirmation

- `src/token-bucket-rate-limiter.test.ts` runs each rule on `createClock()` of `@sinonjs/fake-timers`: a full bucket grants `tokenLimit` acquires at once and the next one waits; a token comes only when a whole period is over; the waiters get the tokens in order; a cancel leaves the line and the next waiter gets the token; a cancel in the step of the turn passes the token on; an abort before the call takes no token; `tryAcquire` spends a free token and gives nothing while a caller waits, also when the timer of the waiter is late; an idle bucket holds at most `tokenLimit`; a period adds `tokensPerPeriod`; a period longer than one timer waits its full time on a few timers; no timer is left before a wait, after a grant and after a cancel; bad options throw a `RangeError`. Two tests run the limiter on `globalThis` in a child process: a process whose only waiter cancelled ends at once, and a process whose only work is a waiter stays alive until it gets its token.
- The mutation script of the write-test skill ran 21 mutants of `src/token-bucket-rate-limiter.ts` on 2026-12-14, each against the test that names its break. 20 were caught. The one that survived sets the timer of a waiter for 0 ms instead of the end of the period: the waiter still gets its token at the end of the period, through a chain of 0 ms timers, so no test that a caller sees fails.
- The sources of the leaders: .NET `src/libraries/System.Threading.RateLimiting/src/System/Threading/RateLimiting/TokenBucketRateLimiter.cs` (dotnet/runtime main, read 2026-12-14) and Go `rate/rate.go` (golang/time master, read 2026-12-14), at the lines above.
