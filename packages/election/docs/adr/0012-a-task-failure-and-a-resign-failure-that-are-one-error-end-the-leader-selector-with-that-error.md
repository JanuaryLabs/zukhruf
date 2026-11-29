# A task failure and a resign failure that are one error end the leader selector with that error

Superseded in part on 2026-11-29 (#6537) for its second consequence. `Term.resign` and a lost term also end with one error when both of their steps fail with it, and `#lead` runs on the same private function, `cleanUpAfter` ([ADR 0013](./0013-a-term-whose-two-steps-fail-with-one-error-ends-with-that-error.md)).

Status: Accepted 2026-11-29 (backlog #6196).

Decision-makers: the zukhruf session 780b5611 decided from the sources below.

[ADR 0011](./0011-a-leader-selector-runs-a-task-each-time-it-wins-a-term-of-a-leader-election.md) keeps the table of [mutex ADR 0034](../../../mutex/docs/adr/0034-a-leader-selector-of-the-mutex-runs-a-task-each-time-it-leads-and-requeues-as-apache-curator-does.md). A task that rejected ends the selector with its failure. A resign that failed after the task resolved ends the selector with that failure. The table has no row for a task that rejected and a resign that failed too.

`#lead` of `src/leader-selector.ts` resigned the term with `await using term = won`. A backend can fail both steps with one error object: a client whose connection was lost rejects each call with the same error, so the task's write and the release both reject with it. Then the selector ended with a `SuppressedError` whose `error` and `suppressed` were both that error. A caller that compared `ended` with the failure it knew found another object, and the only failure was wrapped in itself.

The sources, read on 2026-11-29:

| Source                                                                                                 | Two failures of one scope                                                                                                                            | One error twice                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JavaScript, `using` (TC39 explicit resource management, `spec.emu:1125-1131`, DisposeResources)        | A dispose that throws after a throw makes a new `SuppressedError`: `error` is the failure to dispose, `suppressed` is the earlier one.               | No identity check: Node 26.13.1 gives `SuppressedError` with `error === suppressed` (probe below).                                                                     |
| Python, `Python/errors.c:204-210`; `Lib/contextlib.py:639` (`ExitStack._fix_exception_context`)        | The new exception gets the earlier one as its `__context__`.                                                                                         | "Avoid creating new reference cycles through the context chain": `if (exc_value != value)`. `ExitStack` leaves the context when it already `is` the earlier exception. |
| Java, `java/lang/Throwable.java:1099-1101` (`addSuppressed`)                                           | try-with-resources adds the failure of `close` to the body's exception as suppressed.                                                                | `if (exception == this) throw new IllegalArgumentException("Self-suppression not permitted")`.                                                                         |
| Apache Curator, `LeaderSelector.java:436-466` (`doWork`)                                               | `catch (Throwable e)` drops the task's failure (`:440-442`); a failed `mutex.release()` is logged and ignored, "this is just a safety" (`:452-459`). | Never two: neither failure reaches a caller.                                                                                                                           |
| Kubernetes client-go, `tools/leaderelection/leaderelection.go:284-303` (`Run`), `:621-660` (`release`) | `OnStartedLeading` returns nothing, and `Run` returns nothing; a failed release is logged, "Failed to release lease", and returns `false`.           | Never two: neither is returned.                                                                                                                                        |

Two leaders of the selector report no failure at all, so they set no rule for two. The languages set it: two distinct failures keep both, with the failure to dispose outermost. Python and Java refuse to chain or suppress an exception under itself; JavaScript's `using` has no such check.

## Decision

When the task rejects and the resign rejects too, `#lead` compares the two by identity:

- **The same object:** the selector ends with that failure. `ended` and the dispose reject with it, as for a task that rejected.
- **Two objects**, even of one class and one message: the selector ends with a `SuppressedError` whose `error` is the failure to resign and whose `suppressed` is the task's failure, the shape of `using` and of `Term.resign`.

`#lead` resigns in its own code, not with `await using`: the language gives no hook to compare the two failures. `#task` runs the task and rejects only with its failure; `#lead` resigns after it, on each path.

## Considered Options

- **Keep `await using`.** A caller then unwraps a `SuppressedError` of one error in itself, which adds no fact. Python and Java refuse that shape.
- **Keep `await using` and unwrap a `SuppressedError` whose `error` is its `suppressed` after the scope.** It would also unwrap such an error that the task or the backend threw on its own, so the route depends on the data, not on what happened.
- **End with the task's failure always, and drop a resign failure.** Curator and client-go drop it into a log. This repository has no silent failure (mutex ADR 0034, `no-silent-catch`), and a distinct resign failure is a second fact: the claim may still be held.
- **Compare by message or class.** Two connections can fail with one message; each is a failure of its own.

## Consequences

- A caller that compared the end of a selector with the failure of its task now finds it also when the resign failed with that failure.
- `Term.resign` itself still suppresses with `await using` when its release and its close fail: the same shape can come from it when both steps fail with one error. That site is outside this decision.

## Confirmation

- Probe (`node --version` v26.13.1): `await using` over a dispose that throws the body's own error gives `SuppressedError` with `error === suppressed`; over another error, `error` is the new one and `suppressed` the body's.
- `src/leader-selector.test.ts`, describe "A resign that fails": "a task that fails, and a resign that fails with the same error, end the selector with that error, not with the error suppressed under itself" was red before the fix (`SuppressedError: An error was suppressed during disposal` at `leader-selector.ts:147`) and is green after it. A `test.each` "a task that fails, and a resign that fails with another error …" has a row with two messages and a row with two errors of one message; both assert `error` and `suppressed` by identity.
- Mutations through the write-test `mutate.mjs`, each caught: the old `SuppressedError` of one error in itself; every resign failure collapsed into the task's; the resign failure alone; a comparison by message; the two arguments swapped; the resign skipped after a task failure.
- `election` tests on 2026-11-29: 107 tests, 104 pass, 3 skipped, 0 failed.
