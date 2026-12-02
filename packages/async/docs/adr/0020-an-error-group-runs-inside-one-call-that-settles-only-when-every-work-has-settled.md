# An error group runs inside one call that settles only when every work has settled

Superseded in part on 2026-12-02 (#6975) for when `go` starts its work, and where the check for the abort sits. When a place is free, `go` now starts its work before it returns, as Go's `errgroup.Go` does; a full group still waits. The check for the abort now sits where a work starts, so no work starts under an aborted signal, and the race of the Confirmation below applies only to a `go` that waited for its place ([ADR 0023](./0023-a-go-of-an-error-group-starts-its-work-before-it-returns-when-a-place-is-free-and-no-work-starts-under-an-aborted-signal.md)). The rest of the decision below stays true.

Status: Accepted 2026-12-02 (backlog #6930). Built 2026-12-02 in `src/err-group.ts`.

Decision-makers: a subagent of the zukhruf session 550d4ce3, from the sources of six leaders and probes on Node 26.13.1 (the paper of #6930 and its probes). Ezz chose on one split that the evidence did not decide, the rule of retrieval's fan-out: after a re-ask in plain words ("challenge me"), he chose that retrieval moves onto the error group and waits for every search also on the caller's cancel. Thus the group is structured on a failure and on a cancel alike.

A caller runs many works, at most a number of them at once, and wants the others to stop at the first failure. At least six places write this by hand: N workers on one cursor, an `AbortController`, and `Promise.all` (#6930):

| Place                                                                                     | On a failure, does it wait for the other works?                                                                                                               |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| zukhruf `packages/information-filtering/relevance-filtering/src/decision-scorer.ts:36-68` | No: `Promise.all` rejects at once                                                                                                                             |
| elt `packages/sdks/google/search-console/src/url-inspection.ts:48-113`                    | Yes: the workers return, then it throws                                                                                                                       |
| elt `packages/elt/src/core/computed-refresh.ts:443-475`                                   | Yes                                                                                                                                                           |
| deepagents `packages/orchestrator/src/pro-mode.ts:74-92`                                  | No                                                                                                                                                            |
| finetuning `apps/finetuning/src/webmcp-collector/collect.ts:178`                          | No: after one worker fails, the others keep taking jobs (#4540)                                                                                               |
| zukhruf `packages/retrieval/src/fan-out.ts:12-34` (no limit)                              | No ([retrieval ADR 0017](../../../retrieval/docs/adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)) |
| zukhruf `packages/mutex/src/semaphore/semaphore.ts:155-183` `#waitFor` (no limit)         | Yes: `Promise.allSettled`                                                                                                                                     |

Node.js has no such group. In a probe on Node 26.13.1 (`probes/readable-map.out`), `Readable.map` with `{ concurrency: 3 }` kept the order and the limit, but the signals of the other items were still not aborted 20 ms and 170 ms after the call rejected. No package of npm does the job either (see the README, "Why not a package of npm or Node").

The industry calls this rule structured concurrency: a work cannot outlive the block that started it. Each of the six leaders that has a group of works waits for every work before the group ends:

| Leader                                       | The group ends                                                                                                                           | Source                                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Go `errgroup`                                | "Wait blocks until all function calls from the Go method have returned, then returns the first non-nil error"                            | `errgroup.go:53-55`                                                       |
| .NET `Parallel.ForEachAsync`                 | The last worker to end completes the task; on the caller's cancel, `TrySetCanceled(_externalCancellationToken)` after every worker ended | `Parallel.ForEachAsync.cs:614-665`, `:648`                                |
| Python `asyncio.TaskGroup`                   | `__aexit__` waits for every task                                                                                                         | `Lib/asyncio/taskgroups.py:72`                                            |
| Trio nursery                                 | The nursery waits for every child before it exits                                                                                        | `src/trio/_core/_run.py:1242-1330`                                        |
| Kotlin `coroutineScope`                      | When a child fails, "the scope fails, cancelling all the other children and its own block"; the call returns only after they complete    | `CoroutineScope.kt:758`, `:842`                                           |
| Java `StructuredTaskScope` (JEP 505, JDK 25) | "The `close` method always waits for threads executing subtasks to finish, even if the scope is cancelled"                               | [JEP 505](https://openjdk.org/jeps/505), `probes/leaders/jep505.html:184` |

The JavaScript world rejects at once: `Promise.all`, p-map, p-limit, async `mapLimit`, Effect for promise works, and retrieval's `fanOut`.

## Decision

An error group runs inside one call, `ErrGroup.run(options, body)`. The call settles only when the body and every work that it started have settled. This holds on every end: a failure, the caller's cancel, a throw of the body, and `stop()`.

```ts
await ErrGroup.run({ limit: 8, signal }, async (group) => {
  for await (const article of feed)
    await group.go(async (signal) => {
      scored.push(await score(article, { signal }));
    });
});
```

- **The scope is a callback.** The group owns the start and the end, and the body fills the middle: a Template Method, as `BackgroundService.start`, `Lock.run` and `Future.run` of this package. No group outlives its call, and no caller can forget a wait.
- **The caller's cancel aborts every work, the run waits, and then it rejects with `signal.reason`.** .NET does the same (`TrySetCanceled(_externalCancellationToken)` once all workers end). A caller that must reject at once cancels its own wait: `untilAborted(ErrGroup.run(…), signal)`. The works then go on after the call rejected, as the glossary's cancel says.
- **`stop()` ends the group early with no failure.** It aborts the signal, and the run resolves once every work has settled. Python 3.15 `TaskGroup.cancel()` (`taskgroups.py:321`; the docs add it in 3.15, `Doc/library/asyncio-task.rst:372`) and Trio `nursery.cancel_scope.cancel()` do the same. The name is `stop`, not `cancel`: in this glossary a cancel stops one's own wait, and an owner stops work ([ADR 0018](./0018-work-that-a-caller-owns-runs-as-a-background-service-that-a-dispose-stops-and-waits-for.md)).
- **`limit` is required, with no default.** The leaders disagree: Go's zero `Group` has no limit, .NET's default is `Environment.ProcessorCount` (`Parallel.ForEachAsync.cs:502`), `Readable.map`'s is 1 (recalled from the Node docs), and p-map's is `Infinity`. Thus the caller says it. `Infinity` means no limit, as in p-map and p-limit. A limit that is not a positive integer and not `Infinity` is a `RangeError`. A 0 is refused: Go's "A limit of zero will prevent any new goroutines from being added" (`errgroup.go:136`) gives a run that never ends.
- **The source is the body's own loop, and `go` waits for a free place.** Go's `Go` "blocks until the new goroutine can be added without the number of goroutines in the group exceeding the configured limit" (`errgroup.go:66-67`). Python, Trio, Kotlin and Java also start the works from the body. A free place pulls the next item, as N workers on one cursor do today, with no count of workers and no cursor. `go` resolves when the work started, not when it ended. `ErrGroup.map` is the source-driven form, as .NET's ([ADR 0022](./0022-the-error-group-takes-the-name-of-gos-errgroup-and-ships-map-and-trygo-in-its-first-release.md)).
- **`go` gives no result.** A work writes where its caller wants, as in Go, .NET and Trio. `ErrGroup.map` gives the results in input order.
- **No clock.** The group waits on works, never on time. A time limit is a signal that the caller gives, as for a wait group ([ADR 0015](./0015-a-wait-group-counts-disposable-tokens-and-may-count-up-again-after-zero.md)).

## Considered Options

- **Reject at once on the first failure, as `Promise.all` and retrieval ADR 0017.** It lost: none of the six leaders does it. The mutex needs the wait: in `#waitFor`, a grant that comes after the goal must go back, so every wait must settle before the permit keys are disposed. A wait for every work can be made to reject at once by the caller (`untilAborted`); the opposite cannot be built from outside.
- **Reject at once on the caller's cancel, and wait only on a failure.** This was the paper's first rule for retrieval. It lost: Ezz chose the structured rule for both ends, as .NET, Python, Trio, Kotlin and Java do. The host that needs it at once has `untilAborted`.
- **A constructor and a dispose: `await using group = new ErrGroup(…)`.** It lost. A dispose gets no word about how the block ended (`probes/dispose.out`: `dispose args: 0`), so it cannot abort on the body's error and only wait otherwise, as Python's `__aexit__` does. A throw from both the block and the dispose gives a `SuppressedError` that hides the class of the body's error (`probes/dispose.out`: `instanceof Body: false`). A forgotten `wait()` would be silent.
- **A default limit**, such as .NET's `ProcessorCount` or `Readable.map`'s 1. It lost: the leaders disagree, and a count of CPUs is no limit for I/O works.
- **An iterable source on `run`, with a worker count**, as .NET's only form. It lost for `run`: 5 of 6 leaders start the works from a body. It ships as `ErrGroup.map`.
- **`go` that runs the work after the abort with an aborted signal**, as Go. It lost to Python ("is shutting down", `taskgroups.py:231`) and .NET (it takes no more items from the source): a producer loop then ends by itself, and a long source is not walked to its end ([ADR 0021](./0021-the-first-failure-of-an-error-group-aborts-one-shared-signal-and-the-run-rejects-with-that-failure-as-it-is.md)).

## Consequences

- A work that ignores its signal keeps the run pending until it ends, and a work that never ends keeps it pending for ever. The leaders accept the same risk: Go's `Wait` blocks on a goroutine that ignores its context, and JEP 505 says that subtasks that "do not respond to interrupts … may delay the closing of a scope indefinitely" (`jep505.html:184`). A work must honour its signal.
- After the release, the places of the table move onto the group, each in its own backlog item: relevance-filtering's `DecisionScorer`, retrieval's `fanOut`, mutex `Semaphore#waitFor`, elt's url inspection and computed refresh, deepagents' pro mode, and finetuning's `collect.ts` (#4540 is fixed by construction).
- retrieval's move reverses retrieval ADR 0017's "a composite rejects at once when it aborts" and its rejected option "wait for the children". retrieval records that in a status paragraph on its ADR 0017, a new ADR of its own, and a recipe for hosts: make your own store or session honour the signal (Postgres `pg_cancel_backend`, SQL Server `request.cancel()`, `fetch`'s signal), with a host test that aborts the signal and asserts that the call settles.
- This decision reverses the Considered Option "a `go(work)` beside `add`" of [ADR 0015](./0015-a-wait-group-counts-disposable-tokens-and-may-count-up-again-after-zero.md) for a new class, not for `WaitGroup`: a wait group still only counts.

## Confirmation

- The sources of the leaders, read for the #6930 paper: Go [`errgroup.go`](https://github.com/golang/sync/blob/master/errgroup/errgroup.go) `:53-58`, `:66-72`, `:136`; .NET [`Parallel.ForEachAsync.cs`](https://github.com/dotnet/runtime/blob/main/src/libraries/System.Threading.Tasks.Parallel/src/System/Threading/Tasks/Parallel.ForEachAsync.cs) `:415-500`, `:502`, `:614-665`; Python [`taskgroups.py`](https://github.com/python/cpython/blob/main/Lib/asyncio/taskgroups.py) `:72`, `:228-231`, `:321`; Trio [`_run.py`](https://github.com/python-trio/trio/blob/main/src/trio/_core/_run.py) `:1084`, `:1242-1330`; Kotlin [`CoroutineScope.kt`](https://github.com/Kotlin/kotlinx.coroutines/blob/master/kotlinx-coroutines-core/common/src/CoroutineScope.kt) `:758`, `:842`; Java [JEP 505](https://openjdk.org/jeps/505).
- The probes on Node 26.13.1: `probes/readable-map.out` (Node aborts no signal of the other items), `probes/dispose.out` (a dispose gets no argument; a `SuppressedError` hides the body's class).
- The tests of `src/err-group.test.ts` (#6930), on real timers: "the run rejects only after the works that the failure aborted have settled", "the run rejects with the error of the body only after the works settled", "every work sees the caller's reason, and the run waits for every work, then rejects with that reason", "stop aborts the signal with an AbortError, and the run resolves once every work settled", "a stop after a failure does not hide the failure", a `RangeError` for a limit of 0, -1, 1.5, NaN and -Infinity, "at most limit works run at once, and go resolves when its work started, not when it ended", "a limit of Infinity starts every work without a wait", "the run waits for a work that a work started", and "go and tryGo after the run settled are a bug".
- The build found one race: a permit that `SemaphoreSlim` grants in the same step as the abort (a body that calls `go` and then throws at once). `go` now gives that permit back and rejects with the group's reason; before, the work started under an aborted signal, and a work that waits for the abort never ended (test "a go whose place comes in the same step as the abort never starts its work").
