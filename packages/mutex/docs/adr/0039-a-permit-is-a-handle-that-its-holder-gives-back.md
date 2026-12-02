# A permit is a handle that its holder gives back

Status: Accepted 2026-12-01 by Ezz (backlog #6848). Built 2026-12-01 in `src/semaphore/semaphore.ts` (ef47e5ad). Ezz ruled "Handle" after the leading systems below were set out in chat without the test runner's need; the semaphore takes its inputs as one object, `new Semaphore({ mutex, name, permits })` (Ezz: "better if it was object and yes mutex"), as `new MutexElection({ key, clock })` does.

Status 2026-12-01, built: in `src/semaphore/semaphore.ts` (#6848).

Status 2026-12-02: `@zukhruf/async`'s semaphore stays in `@zukhruf/async`, renamed `SemaphoreSlim` (ADR 0038 status), so the consequence below about its users does not happen.

Status 2026-12-01, first: Proposed.

Status 2026-12-01, second: its first main reason was gone. Ezz rejected the consumer below: "test hooks are banned" (his CLAUDE.md, and `zukhruf/no-test-lifecycle-hooks` of `@zukhruf/eslint`, which no test file of this workspace breaks). A runner that adds a `beforeEach` and an `afterEach` around every test is the same hidden lifecycle. So #6828 does not take a permit in hooks, and this decision must be argued again from the leading systems alone before Ezz rules on it.

Decision-makers: the zukhruf session 550d4ce3 proposes it from the leading systems below and from the first consumer's need; Ezz rules on it on paper.

## Context

`Mutex` holds a key for the life of one task: `mutex.acquire(key, task)` and `Key.run(task)`. Only the mutex releases the key, so a caller cannot forget a release or release twice (`src/mutex/mutex.ts`).

The first consumer of the semaphore cannot give a task. The test runner of `@zukhruf/nx` (#6828) takes a permit in a `beforeEach` hook and gives it back in an `afterEach` hook. The wait must be in the hook: Node runs a test's time limit only around the test's body, and a hook with `timeout: Infinity` can wait as long as it needs. A probe on Node 26.13.1 showed it: a `beforeEach` that waited 1,500 ms before a test with a 500 ms time limit, and the test passed (`~/.claude/scratch/6828/hook-timeout-probe.test.mjs`).

The leading systems give the caller a handle:

| System                                   | Take                                                                         | Give back                                                       |
| ---------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Apache Curator `InterProcessSemaphoreV2` | `Lease acquire()`, `acquire(qty)`, `acquire(time, unit)` (null on a timeout) | `Lease.close()`, `returnLease(lease)`                           |
| Go `x/sync/semaphore.Weighted`           | `Acquire(ctx, n) error`, `TryAcquire(n) bool`                                | `Release(n)`; more than held panics                             |
| .NET `SemaphoreSlim`                     | `Wait()`, `WaitAsync(token)`                                                 | `Release()`                                                     |
| `@zukhruf/async` `Semaphore`             | `acquire({ signal })`, `tryAcquire()`                                        | dispose the permit: `using permit = await semaphore.acquire(…)` |

## Decision

`semaphore.acquire({ signal })` resolves to a `Permit`, and `semaphore.tryAcquire()` to a `Permit` or `undefined`. A `Permit` is an `AsyncDisposable`: the holder gives it back with `await using permit = await semaphore.acquire({ signal })`, or with `await permit[Symbol.asyncDispose]()` from another callback. A second dispose of one permit does nothing. A permit has a `signal` that aborts when the lock store may grant its key to another holder ([ADR 0013](./0013-a-lost-lease-aborts-the-signal-of-the-lease.md)).

A permit has no fencing token. A fencing token lets a resource refuse the writes of a stale exclusive holder ([ADR 0003](./0003-a-fencing-token-on-every-lease.md)); P holders share the resource of a semaphore at the same time, so no write is stale for being second. None of the leading semaphores has one.

`Mutex` keeps its task form. The two forms differ because their consumers differ: a key guards a piece of work, and the task is that work; a permit guards a share of a capacity that a host takes and gives back at two points of its own life.

## Considered Options

- **A handle that the holder disposes (chosen).** Every leading semaphore gives one, and the first consumer needs one. Its cost: a holder can forget to give the permit back; `await using` and the release after the holder's death limit that cost.
- **A task form only, as `Mutex` (`semaphore.run(task)`).** The test runner cannot use it: its take and its give-back are two hooks. Rejected.
- **Both forms.** Two ways to do one thing. A caller with a task writes `await using permit = …` before the work. Rejected.

## Consequences

- `@zukhruf/async`'s `Semaphore` users keep the shape they have, with `await using` in place of `using` when it moves here (#6848).
- The README says that a permit must be disposed, and shows `await using`.
