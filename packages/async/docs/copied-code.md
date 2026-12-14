# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## The timer of a rate limiter that runs on a clock

**`#schedule`: the one lazy timer that is set only while callers wait and cleared once the line is empty, capped at TIMER_MAX so that a longer wait runs on a chain of timers (ADR 0009, ADR 0025, ADR 0026), and the call to `#schedule` after a caller leaves the line.**

- Places: `src/token-bucket-rate-limiter.ts` (`acquire`, `#grant`, `#schedule`) and `src/sliding-window-rate-limiter.ts` (`acquire`, `#grant`, `#schedule`).
- Same: the timer is set after a caller joins the line, the call after a cancel clears it when the line is empty, a timer that fires sets `#timer` to undefined and grants, and the wait is `Math.min(Math.max(left, 0), TIMER_MAX)`.
- Differs: when the time is up. The bucket's timer runs to the next period boundary (`#counted + #period`), the window's to the moment the oldest grant leaves the window (the oldest time of the ring plus `#window`). An early timer of the chain adds no period in the bucket and grants nothing in the window, because each `#grant` reads the clock.
- Not counted: the line of waiters and its cancel rules, which both limiters and `src/semaphore-slim.ts` take from `src/wait-line.ts` (ADR 0013). `SemaphoreSlim` has no clock and no timer: a dispose frees its permit, not the time.
- Rule: mirror every fix in both copies and name both files in the commit. Extract at a third rate limiter on a clock.

## Tests in two places

**The tests of the cancel rules and of the timers of a rate limiter on a clock: "a waiter that cancels … leaves the line", "a cancel that comes at the moment the waiter gets … passes … on to the next waiter", and "the limiter holds no timer while no caller waits: before a wait, after a grant and after a cancel".**

- Places: `src/token-bucket-rate-limiter.test.ts` and `src/sliding-window-rate-limiter.test.ts`.
- Same: the arrange, the act and the timer counts. Each file builds its own limiter, and the window's cancel test also asserts the moment on the clock at which the next waiter gets its place.
- Rule: mirror every fix in both copies and name both files in the commit.
