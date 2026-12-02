# The first failure of an error group aborts one shared signal, and the run rejects with that failure as it is

Status: Accepted 2026-12-02 (backlog #6930). Built 2026-12-02 in `src/err-group.ts`.

Decision-makers: a subagent of the zukhruf session 550d4ce3, from the sources of six leaders and probes of six npm packages (the paper of #6930). The evidence decided this record. Ezz accepted the paper with its rulings on 2026-12-02.

An error group runs works under one signal ([ADR 0020](./0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md)). When a work fails, three questions stay: what the other works see, which error the run gives, and what a work that ends because of the abort counts as.

The places that write the group by hand already abort a shared signal with the failure: retrieval's `fanOut` calls `siblings.abort(error)` (`packages/retrieval/src/fan-out.ts:12-34`), and relevance-filtering's `DecisionScorer` calls `failed.abort(error)` (`decision-scorer.ts:36-68`). elt catches by class: `failures.find((f) => f instanceof EscalatedFailure)` (elt ADR 0037).

| Leader                       | What the other works see                                         | The error that the group gives                                                                                                           | Source                                  |
| ---------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Go `errgroup.WithContext`    | `context.WithCancelCause`: the first error is the cause          | The first, once (`errOnce`)                                                                                                              | `errgroup.go:32`, `:49`, `:94-97`       |
| .NET `Parallel.ForEachAsync` | The shared token is cancelled                                    | Every exception; `await` rethrows the first, "the initial exception that triggered the operation to shut down"                           | `Parallel.ForEachAsync.cs:655-662`      |
| Python `asyncio.TaskGroup`   | The other tasks are cancelled                                    | An `ExceptionGroup` of all                                                                                                               | `taskgroups.py:72`, `:260`              |
| Trio nursery                 | The scope is cancelled                                           | An `ExceptionGroup` of all (`strict_exception_groups=True`)                                                                              | `_run.py:1084`                          |
| Kotlin `coroutineScope`      | The other children are cancelled                                 | The first (recalled: the others as suppressed, not read for this record)                                                                 | `CoroutineScope.kt:758`                 |
| Java `StructuredTaskScope`   | The scope is cancelled                                           | `FailedException` with one cause                                                                                                         | [JEP 505](https://openjdk.org/jeps/505) |
| JavaScript                   | `Promise.all`, p-map, async: nothing; Effect: the fiber's signal | `Promise.all`: the first; p-map with `stopOnError: false` and `@supercharge/promise-pool`: an `AggregateError` (`probes/candidates.out`) | `probes/candidates.out`                 |

## Decision

The first failure aborts the group's one signal, with the failure as its reason. The run rejects with that failure, as it is.

- **One signal for every work.** The group's signal is `AbortSignal.any([caller, own])`, or the own one alone when the caller gives `signal: undefined`. Each work gets it as its argument: `go(async (signal) => …)`. It aborts on the first failure of a work, a throw of the body, the caller's abort, or `stop()`.
- **The failure is the reason.** A work that reads `signal.reason` sees the error that stopped the group, as Go's `context.Cause`.
- **The run rejects with the first failure as it is**, not wrapped. A caller that catches by class, such as elt's `instanceof EscalatedFailure`, keeps working. The later failures are dropped, as Go drops them: most of them are aborts that the first one caused, as .NET's source says.
- **A work or a body that ends with the group's own reason is no failure.** This is the rule of `BackgroundService` ([ADR 0018](./0018-work-that-a-caller-owns-runs-as-a-background-service-that-a-dispose-stops-and-waits-for.md)), as .NET does not report an `OperationCanceledException` after its token, and as mutex `#waitFor` compares `error === stop.signal.reason` today. A body that rethrows the reason that came out of `go` thus gives the same cause, not a new one.
- **After the abort, `go` rejects with the group's reason, and the work never starts.** Python raises `RuntimeError("TaskGroup … is shutting down")` (`taskgroups.py:231`), and .NET takes no more items from the source. The body's loop then ends at its next `await group.go(…)`, so a long source is not walked to its end. `tryGo` gives `false`.
- **A failure is data until the run reads it.** A `Future` holds it ([ADR 0014](./0014-a-future-keeps-its-failure-as-data-and-only-a-wait-rejects.md)), so a failure leaves no unhandled rejection while the other works settle.

## Considered Options

- **An `AggregateError` of every failure**, as .NET's `Task.Exception`, Python and Trio. It lost: elt's catch by class and every other catch by class would walk it, and the later failures are mostly the aborts that the first caused. A caller that needs every failure catches inside its works (elt ADR 0037 keeps that rule with elt).
- **A signal per work, linked to the group**, as p-queue needs by hand. It lost: one signal does the job, and the leaders share one context, token or scope.
- **An abort with a reason of the package, with the failure as its `cause`.** It lost: a work then cannot tell the stop from the caller's cancel by identity, and Go's `WithCancelCause` gives the error itself.
- **A class of error for the group.** It lost: no caller's next step differs by a class (`go` after the run settled is a bug, and gets a plain `Error`).

## Consequences

- A work that throws after the abort with an error of its own, not the group's reason, is a failure. The run still rejects with the first failure, so that error is dropped.
- elt's computed refresh keeps its own rule: a failure stops new batches but does not abort the batches in flight. It passes `signal: undefined`, catches inside its works, and moves only the limit and the wait onto the group (#6930).

## Confirmation

- The sources of the leaders, read for the #6930 paper: Go [`errgroup.go`](https://github.com/golang/sync/blob/master/errgroup/errgroup.go) `:32`, `:48-49`, `:94-97`, `:123-126`; .NET [`Parallel.ForEachAsync.cs`](https://github.com/dotnet/runtime/blob/main/src/libraries/System.Threading.Tasks.Parallel/src/System/Threading/Tasks/Parallel.ForEachAsync.cs) `:648`, `:655-662`; Python [`taskgroups.py`](https://github.com/python/cpython/blob/main/Lib/asyncio/taskgroups.py) `:228-231`, `:260`; Trio [`_run.py`](https://github.com/python-trio/trio/blob/main/src/trio/_core/_run.py) `:1084`.
- The probes of `probes/candidates.out` and `probes/ignore.out` (items 0 to 5, limit 3, item 1 fails at 10 ms): only p-queue with a hand-built shared controller and Effect aborted the signals of the other works.
- The tests of `src/err-group.test.ts` (#6930): "the first failure aborts the signal of the other works with that failure, and the run rejects with the same object", "a later failure is dropped, and the run rejects with the first", "a failure leaves no unhandled rejection while the other works settle", "works that rethrow the group's reason after the stop are no failure, and the run resolves", "go rejects with the group's reason and never starts its work, and a body that rethrows it gives the first failure", and "a go that waits for a place when the group aborts leaves the line, rejects with the group's reason, and its work never starts".
