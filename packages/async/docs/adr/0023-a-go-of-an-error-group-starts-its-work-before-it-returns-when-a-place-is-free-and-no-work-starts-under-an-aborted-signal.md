# A go of an error group starts its work before it returns when a place is free, and no work starts under an aborted signal

Status: Accepted 2026-12-02 (backlog #6975). Built 2026-12-02 in `src/err-group.ts`.

Decision-makers: Ezz, on one split that the evidence did not decide (2026-12-02, option (a) of #6975): "you said that was missing functionality from Golang. if so let's have it". A subagent of the zukhruf session that ran #6975 placed the abort check from the tests below.

Before this decision, `group.go(work)` awaited `#reserve()`, which awaits `SemaphoreSlim.acquire`, also when a place was free. The work started one step after the call, not in the call. Go's `Go` starts the goroutine in the call when the limit allows it (`errgroup.go:66-72`), and .NET's `SemaphoreSlim.WaitAsync` completes at once when a permit is free. A caller in elt (#6962) saw the delay and called `tryGo` first.

The probe of #6962 (`~/.claude/scratch/6962/probe/go-start.ts`) showed a second fact. With a limit of 2, a work that fails at once, and `await group.go(…)` in a loop, the second work never starts, also when `go` starts the first work in the call. The failure of the first work aborts the group one step later, before the body's `await` of the first `go` ends. After the abort, `go` rejects ([ADR 0021](./0021-the-first-failure-of-an-error-group-aborts-one-shared-signal-and-the-run-rejects-with-that-failure-as-it-is.md)). Thus this decision does not change that case.

The tests of this change found a bug on HEAD. `#reserve` checked the abort after the place came, but `go` takes one more step before it starts the work. An abort in that step went through: the work started, and its signal had aborted. With limit 1, a `go` that waits for a place, and an abort N steps after the place frees, the work started under an aborted signal at step 4 (a throw of the body) and at step 5 (`stop()`, the caller's cancel).

## Decision

`go` starts its work before it returns when a place is free, and the check for the abort sits where a work starts.

- **When a place is free and the group has not aborted, `go` starts `work(signal)` before it returns**, as `tryGo` does. It still returns a promise, which resolves at once. After the run settled, `go` still rejects with a plain `Error`; it does not throw.
- **When the group is full, `go` waits for a place**, in the line of the semaphore, as before. `SemaphoreSlim.tryAcquire` gives no permit while a caller waits in the line, so the start in the call never passes a `go` that waits.
- **After the abort, `go` rejects with the group's reason, and the work never starts.** ADR 0021 stays.
- **The check for the abort sits in `#start`, where every work starts.** After the abort, `#start` gives back the place and the count of the work in flight, and throws the group's reason. No work starts under an aborted signal, whatever step the abort comes in after the place. `#reserve` no longer checks the abort. This also covers `ErrGroup.map`, which reads an item between its place and its start.

## Considered Options

- **`go` waits for the place also when one is free** (the state before). It lost: Ezz chose Go's behaviour.
- **`go` after the abort starts the work with an aborted signal, as Go's `Go` does**, so that a work that fails at once does not keep the next work from starting. It lost: it reverses ADR 0021, which keeps a producer loop from walking a long source to its end ([ADR 0020](./0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md), "Considered Options").
- **The check for the abort stays in `#reserve`.** It lost: `go` and `map` take more steps between `#reserve` and `#start`, and an abort in those steps starts a work under an aborted signal.

## Consequences

- A loop of `await group.go(…)` starts each work in the call when a place is free. A caller no longer needs `tryGo` first for that.
- A loop whose first work fails at once still starts no later work. A caller that wants every work started before any failure counts starts them with `tryGo` in one step, or with `ErrGroup.map`.
- The race of ADR 0020's Confirmation applies only to a `go` that waited for its place.

## Confirmation

- The tests of `src/err-group.test.ts` (#6975):
  - "go while a place is free starts its work before go returns, and go on a full group starts its work only once a place frees": with a limit of 2 and three works, the work of each `go` has started when the call returns, for the first two (`[true, true, false]`), and the third starts only when a place frees.
  - "a go that waits for a place never starts its work under an aborted signal when {a throw of the body | stop() | the caller's cancel} comes {0 to 7} steps after the place frees: it rejects with the group's reason, or its work started before the abort": 24 cases. On HEAD, and on the start in the call with the check still in `#reserve`, the cases at step 4 (a throw of the body) and step 5 (`stop()`, the caller's cancel) fail: the work started, and its signal had aborted.
- Mutants in memory, by `mutate.mjs` of the write-test skill, against the 61 tests of `src/err-group.test.ts`: `go` without the start in the call is CAUGHT (1 test fails), and `#start` without its check for the abort is CAUGHT (9 tests fail).
- `nx run async:test`: 195 tests pass. `nx run async:typecheck` passes.
- Go [`errgroup.go`](https://github.com/golang/sync/blob/master/errgroup/errgroup.go) `:66-72` (`Go` blocks only while the group is at its limit, then starts the goroutine).
