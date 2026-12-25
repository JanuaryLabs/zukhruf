# A run keeps going past a failed stage only when the host asks

Changed 2026-12-25 (#10871): what a `break` tells (point 10) now holds for `Symbol.asyncDispose` too. A dispose gives no error for a failed stage or for the host's abort, also when that end came first, and gives an error of the package's own work (point 8) as that error itself. The rule is in [ADR 0006](./0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md).

Changed 2026-12-25 (#10704): a host that leaves the loop (point 10) gets an error of the package's own work (point 8) from its `break`. When the lock cannot be written after the stage in flight, the stage has no record and the next run starts it again, so the host must know. The paragraph of #10209 below says that this error is dropped; that is no longer true. The failure of a stage still gives no error after a `break`: a host that left does not want it, and the next run meets it again. The same holds for the `StagesFailedError` of a `break` at the last `failed` event. A host that leaves with a `throw` keeps its own error. The rule and its sources are in [ADR 0006](./0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md). An output that is there and cannot be looked up, such as one in a folder that the run may not enter or a link that leads to itself, is now an error of the package's own work, as one that cannot be read is. Before, it counted as the failure of the stage. An output that is missing still does.

Changed 2026-12-25 (#10209): the file lock is free when the host's `for await` ends, not a moment later (point 10). The iterator of the stream waits for its `close` ([ADR 0006](./0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md)). So a second run in the statement after a `break` gets the lock, where the run of the measurements below was a `PipelineBusyError`. A `break` while a stage runs returns once that stage ends, and the stage is recorded when it succeeded; the error of a failed lock write is dropped then, as before.

Status: Accepted 2026-12-25 (backlog #10153).

Decision-makers: the implementer sessions of #10153, from the leaders below and a critique of the first draft; a subagent of the capricious session 769dd6c7, on 2026-12-25, on the loop that waits for the lock (#10209), from Node's source. Ezz put the change in scope on 2026-12-24 ("All six steps", on how far the redesign of failures goes), and ruled that a stream API returns Node's object-mode `Readable`.

The [recipe](../recipes/keep-going-past-a-failed-stage.md) shows it as a caller writes it.

Before this decision, each run stopped at the first stage that failed: it threw `StageFailedError`, and no later stage started. This was also true of a later stage that reads nothing from the failed one. A pipeline with one stage for each of ten systems made nothing for the other nine when the first one had no key for its server. A second run met the same failed stage first.

Two terms are new to this package:

- A **failure policy** says what a run does after a stage failed. The term is that of Kubernetes: an admission webhook has [`failurePolicy: Fail | Ignore`](https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/#failure-policy), which "defines how errors encountered while calling the admission webhook are handled". The values here are those of build tools: Make calls the second one `--keep-going`.
- A stage is **upstream-failed** when the run does not start it because a stage upstream of it failed. The term is Airflow's `upstream_failed`. It is not a `skip`, which says that a stage is up to date.

## Decision

1. **The host asks for it in the call.** `run` takes `failurePolicy: 'stop' | 'keep-going'`. Without it, a run stops at the first failed stage, as before. It belongs to the call and not to the stage or the `Pipeline`, because the same stages are run both ways. It is optional, while `removalPolicy` of [ADR 0013](./0013-a-prune-deletes-the-outputs-of-undeclared-stages-only-when-the-host-asks.md) is required. A host that forgets `failurePolicy` gets `stop`, and loses nothing: the next run makes the stages that did not start. A forgotten `removalPolicy` could delete or keep files by accident.
2. **`keep-going` runs each selected stage that has no failed stage upstream,** when it is stale. The order and the checks stay the same, and the run still runs one stage at a time.
3. **Under `keep-going`, a failed stage gives a `failed` event.** Its `error` is the `StageFailedError` that ends a `stop` run. So a stage that starts ends with `done` or `failed`, unless an abort or an error of point 8 ends the run during it. Under `stop` there is no such event: the stream ends with that same error at once, and an event before it would say one fact twice.
4. **Under `keep-going`, each selected stage downstream of a failed one gives an `upstream-failed` event, at its place in the run order.** `failed` names every failed stage upstream of it, also through other `upstream-failed` stages, because those are what a person repairs. The run does not compute the status of such a stage: the failed stage can have left half of an output, so "up to date" would say nothing. Under `stop` there is no such event, since the run never reaches the later stages.
5. **A held stage does not pass a failure on.** A manual stage that is not a target does not run, and its outputs are read as they are ([ADR 0004](./0004-every-cycle-is-refused-and-a-manual-stage-runs-only-as-a-target.md)). A stage that reads only those outputs runs.
6. **A run that had failures ends with an error.** Under `stop` it is the `StageFailedError`, as before. Under `keep-going` it is one `StagesFailedError` after the last event, also when only one stage failed. It extends `AggregateError`, and its `errors` is a list of at least one `StageFailedError`, in run order. Its `message` is the count only: `1 stage failed`, `2 stages failed`. The members say which stages and why, so a report that prints the message above a line for each member says each fact once. A stream that reaches its end with no error is a run with no failure.
7. **The lock records only the stages that succeeded.** This rule did not change:

   | The stage                              | Its entry in the lock after the run      | The next run, when nothing else changed                                                  |
   | -------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------- |
   | It ran (`done`)                        | The new entry, written just after it.    | `skip`                                                                                   |
   | It failed (`failed`)                   | Its old entry, or none when it had none. | It runs, unless it now equals its old entry (below).                                     |
   | It was not started (`upstream-failed`) | Its old entry, or none when it had none. | It is checked after its upstream. It runs when it is stale, or gives `cutoff` or `skip`. |

   The lock does not record a failure or an `upstream-failed` stage. An entry says what the last successful run used and wrote, and the content decides ([ADR 0005](./0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md)). So a failed stage runs again unless its files and inputs, its definition and its code equal its old entry. They are equal when only an output was missing or edited, and the stage wrote the recorded bytes again before it threw. The next run then gives `skip`: the outputs are those of the last successful run.

8. **Only the failure of a stage is kept going past.** That is a `run` that throws, or a declared output that is missing after it. A stage that finished is `done`, also when the host counts its result as incomplete, such as a check of a judge in which some pairs failed: that is the matter of the host, and the stages below it run, unless the host throws from `run`. An error of the package's own work ends the run at once under both policies, as before: a lock that cannot be written, a file that cannot be read for its fingerprint, a code module that does not parse.
9. **An abort still stops at once.** The stream ends with the signal's reason under both policies, and not with a `StagesFailedError`, also when the signal aborts while the last `failed` event still waits in the stream ([ADR 0006](./0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md)). Once the host has read the last event, the run has ended, and an abort changes nothing. Under `keep-going`, the host has read each earlier failure as an event.
10. **The host stops earlier by leaving the loop.** A host that tolerates three failures, or that goes past a missing server and not past a bug, asks for `keep-going`, reads the `failed` events and ends its `for await` with `break` or `throw`. No later stage starts, and the file lock is released when the stream closes, a moment later. So the package needs no count and no test of an error: "a bug stops at once" is a rule of the host.

The API that is added:

```ts
/** What a run does after a stage failed. */
type FailurePolicy = 'stop' | 'keep-going';

/** One item of the stream of a `keep-going` run. `RunEvent` stays as it is. */
type KeepGoingEvent =
  | RunEvent
  | {
      readonly type: 'failed';
      readonly stage: string;
      readonly error: StageFailedError;
    }
  | {
      readonly type: 'upstream-failed';
      readonly stage: string;
      readonly failed: readonly [string, ...string[]]; // in run order
    };

/** The end of a `keep-going` run in which a stage failed. */
class StagesFailedError extends AggregateError {
  declare errors: [StageFailedError, ...StageFailedError[]]; // in run order
}

/** What a run takes under each failure policy. */
type RunOptions = Selection & { readonly signal?: AbortSignal };

class Pipeline {
  // … its other members, and `run` with two signatures:
  run(
    options?: RunOptions & { readonly failurePolicy?: 'stop' },
  ): EventStream<RunEvent>;
  run(
    options: RunOptions & { readonly failurePolicy: FailurePolicy },
  ): EventStream<KeepGoingEvent>;
}
```

- **The two signatures keep `failed` and `upstream-failed` out of a `stop` run.** A host that compares an event of a `stop` run with `'upstream-failed'` does not compile. A policy that is a variable gives the wide type.
- **`EventStream<Event>` is the interface in `src/event-stream.ts`,** which `run` and `prune` return: Node's object-mode `Readable`, with an iterator that types each event.
- **`errors` is written with `declare`.** Without it, the class field replaces the list that `AggregateError` sets with `undefined`.
- **`errors` is not readonly,** because TypeScript declares `AggregateError#errors` as `any[]`, and a readonly tuple does not extend it.

Each part, and the leader that has it (the sources are under Confirmation):

| Part                                                 | Leader                                                                                                                                                                                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep going, chosen for each call                     | Make, Bazel, Ninja, DVC, Snakemake, cargo, Gradle, Turborepo                                                                                                                                                                 |
| A named policy, not a boolean                        | Turborepo's `--continue`: `never`, `dependencies-successful` or `always`. DVC's `on_error`: `fail`, `keep-going` or `ignore`. Kubernetes' `failurePolicy`: `Fail` or `Ignore`.                                               |
| The stages downstream of a failure do not run        | All of them. DVC and Turborepo also have a mode that runs them.                                                                                                                                                              |
| Those stages have a status of their own              | Nx marks them `skipped`, apart from `failure`. Airflow has `upstream_failed`. DVC logs "will be skipped due to this failure".                                                                                                |
| Under `keep-going`, a failure is reported at once    | DVC's `handle_error`, Ninja's `BuildEdgeFinished`                                                                                                                                                                            |
| Under `stop`, a failure is reported once             | DVC: with `on_error="fail"` it raises before it calls `handle_error`. Ninja is the counter-example: it calls `BuildEdgeFinished` for the failure, and then ends with "subcommand failed".                                    |
| One error at the end, also for one failure           | DVC raises one `ReproductionError` that names each failed stage. cargo: "1 job failed", "N jobs failed". Gradle is the counter-example: it throws one failure as itself, and `MultipleBuildFailures` only for more than one. |
| A message that is the count                          | cargo's "N jobs failed", Gradle's "Build completed with N failures."                                                                                                                                                         |
| A run with failures is not a success                 | All of them exit with a status that is not 0.                                                                                                                                                                                |
| A failed stage is not recorded                       | DVC writes a stage to `dvc.lock` only after it succeeded. Ninja writes a command to its build log only after it succeeded.                                                                                                   |
| Only a failure of the work itself is kept going past | Snakemake: "only applies to runtime failures in job execution". Bazel is the counter-example: its flag also covers the analysis phase.                                                                                       |

What each leader does:

| Leader    | Without the option                                                                         | The option                                                | What does not run with it                       | Exit status after a failure              |
| --------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------- |
| GNU Make  | Stops                                                                                      | `-k`, `--keep-going`                                      | The targets that depend on the failed one       | 2                                        |
| Bazel     | Stops                                                                                      | `-k`, `--keep_going`                                      | A target with a prerequisite that was not built | 1                                        |
| Ninja     | Stops after 1 failure                                                                      | `-k N`, 0 for no limit                                    | What needs the failed one                       | That of the last command that failed     |
| Nx        | **Keeps going**                                                                            | `--nxBail` stops at the first failure                     | The dependents, at each depth, as `skipped`     | 1                                        |
| DVC       | Stops                                                                                      | `-k`, `--keep-going`                                      | The dependents, at each depth                   | 1                                        |
| Snakemake | Stops                                                                                      | `-k`, `--keep-going`                                      | The jobs that are not independent of it         | 1                                        |
| cargo     | Stops                                                                                      | `--keep-going`                                            | The crates that need the failed one             | 101                                      |
| Buck2     | **Completes the other requested targets,** and cancels the failed one's other dependencies | `--keep-going` does more, `--fail-fast` does less         | What needs the failed one                       | By the kind of error: 3 for a user error |
| Gradle    | Stops                                                                                      | `--continue`                                              | A task with a dependency that failed            | 1                                        |
| Turborepo | Stops                                                                                      | `--continue=dependencies-successful`, `--continue=always` | The dependents; with `always`, every task runs  | The highest exit code of the tasks       |

## Considered Options

- **Stop at the first failure only, as before.** Make gives its merit: when the purpose is one result that needs every stage, more work is wasted. So it stays the default. As the only choice it hides the other failures: a person repairs one, runs again, and meets the next.
- **Keep going by default.** Nx does it, and Buck2 does it for the other requested targets. The other eight leaders stop. A stage here can call a paid model, so more work after a failure is a choice that the host states.
- **Keep going on request.** Chosen.
- **A required `failurePolicy`,** as `removalPolicy` is. Each call would state a choice whose omission loses nothing (point 1).
- **Tolerate N failures.** Of these leaders only Ninja has it, and a host can count (point 10). A count would also need a value for "no limit". In Ninja it is 0, which reads as "tolerate none".
- **Run the downstream stages too,** as DVC's `--ignore-errors` and Turborepo's `always`. A stage would read a missing or half-written file, and the lock would then record its output as up to date.
- **A policy as a function or an object that gets the failure and decides.** The host has that already: the event brings the error, and leaving the loop is the decision. A function that throws would have no defined owner, which is why ADR 0006 refused a callback.
- **`keepGoing: true`.** `keepGoing: false` does not say what the run does instead, and a boolean has no room for a third policy.
- **A `failed` event under `stop` too,** as Ninja does. The error follows at once and is the same object, so a host that prints both prints the failure twice.
- **One signature, with the two events in `RunEvent`.** The type would then allow `upstream-failed` in a `stop` run, where it cannot come, and each exhaustive `switch` of today would stop compiling for events that its run never gives.
- **A last event with the outcome, and no error.** A host that reads only the events of today would take a run with failures as a success. Each leader ends with a failure.
- **One error class for both policies.** Under `stop` there is exactly one failure, and a list would say that there can be more. The host chose the policy in the same call, so it knows which class comes.
- **Throw the `StageFailedError` itself when `keep-going` met one failure,** as Gradle does. The host would need two branches for one call. With `StagesFailedError` it has one, as with DVC.
- **Keep going past a code module that does not parse,** as Bazel does for a target that fails analysis. Snakemake does not, and this design follows it: such a module is a broken pipeline, not a stage that ran and failed.
- **The operational mark of `@zukhruf/errors` on `StagesFailedError`.** `report` does not read the members of a marked class, so a run with a bug would print `1 stage failed` and no stack. The package cannot know whether a person can fix a failure: only the error that the stage threw says it. `StageFailedError` has no mark for the same reason.
- **Stop at once when the failure is a bug.** The package cannot tell a bug from a missing key without a rule about the host's errors. The host can (point 10).
- **Record the failure in the lock.** The host commits the lock, and a key that is missing on one machine is not a fact about the outputs.

## Consequences

- **An existing host sees no change until it asks for `keep-going`.** The events, the error and the type of a call without `failurePolicy` stay the same. An exhaustive `switch` on `RunEvent`, such as `eventLine` in capricious `packages/cli/src/render.ts`, still compiles.
- **A host that asks for `keep-going` handles two more events and `StagesFailedError`.** That class is not a `StageFailedError`, so a check for `StageFailedError` alone misses it. The exit status is the host's.
- **`report` of `@zukhruf/errors` fits with no code here** ([errors ADR 0006](../../../errors/docs/adr/0006-a-class-says-that-a-person-can-fix-its-error-and-report-gives-a-host-the-message-or-the-stack-text.md)). It finds an unmarked `AggregateError` operational only when it has members and each member is. A `StageFailedError` has no mark either, so its `cause` decides. When every cause is operational, the message is the count, then a line for each stage with its cause. When one is not, the report is `unexpected`: nine missing keys and one bug are a bug. It then holds the stack of the `StagesFailedError`, of each member and of each cause, also of the operational ones. At most 100 errors print, and the text says how many it left out. So `StagesFailedError` has no mark of its own.
- **A host prints each failure in one place.** It prints the `failed` events and then only the `message` of the `StagesFailedError`, or it prints no `failed` event and gives the error to `report`.
- **An error of point 8, or an abort, ends the run in place of the `StagesFailedError`.** The host has the earlier failures as events.
- **A host that stops at a failure iterates the stream of `run` itself.** `break` in that loop, and `take(2)` on that stream, stop before the next stage starts ([ADR 0006](./0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md), its paragraph of 2026-12-24 (#10035)). An operator that buffers, such as `find` or `filter`, lets more stages start. A `filter` buffers the events that it keeps, so the fewer it keeps, the more stages start: `filter` for the `failed` events, then `take(1)`, can run every later stage.
- **Only the iteration is typed.** An event in the callback of a stream operator is `any`, as `@types/node` declares it, so a host that needs the `error` of a `failed` event reads it in a `for await`.
- **The stream type is that of ADR 0006 as superseded in part on 2026-12-24 (#10035).** `run` gives an `EventStream`, not the `AsyncIterable` of the change before it. This design adds only the second event type.
- **`upstream-failed` follows the declared files only.** A stage that reads a file of the failed stage and does not declare it runs.
- **A failed manual stage can leave half of an output,** and a later run in which it is not a target reads that output as it is. That is so today, and `plan` shows the stage as stale.
- **The failed stage's files stay** ([ADR 0008](./0008-the-package-never-deletes-an-output.md)), and so does the partial progress that it keyed by its fingerprint ([ADR 0012](./0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md)).
- **`plan` takes no policy.** It does not know which stage will fail. After a run with failures it lists each failed stage that is still stale (point 7) with its reasons, and each stage below it with the reason `upstream`.

## Confirmation

Sources, read on 2026-12-24:

- GNU Make: [Errors in Recipes](https://www.gnu.org/software/make/manual/html_node/Errors.html) ("Normally make gives up immediately in this circumstance, returning a nonzero status", and what `-k` continues with), and [How to Run make](https://www.gnu.org/software/make/manual/html_node/Running.html) ("The exit status is two if make encounters any errors").
- Bazel: [`--keep_going`](https://bazel.build/docs/user-manual#keep-going) ("the execution phase of a build stops when the first error is encountered", and what the option does in the analysis phase), and the [exit codes](https://bazel.build/run/scripts) ("1 - Build failed").
- Ninja 1.13.2: `-k N` with the default 1 ([`src/ninja.cc`](https://github.com/ninja-build/ninja/blob/v1.13.2/src/ninja.cc#L242) line 242). In [`src/build.cc`](https://github.com/ninja-build/ninja/blob/v1.13.2/src/build.cc#L795-L816): the count and the final error (lines 795-816); `FinishCommand` calls `BuildEdgeFinished` for a failure too ([line 907](https://github.com/ninja-build/ninja/blob/v1.13.2/src/build.cc#L907)), and its part that writes the build log "only applies to successful commands" (line 910); the exit status is the one that `SetFailureCode` keeps ([line 1063](https://github.com/ninja-build/ninja/blob/v1.13.2/src/build.cc#L1063)).
- Nx: [`--nxBail`](https://nx.dev/docs/reference/nx-commands), "Stop command execution after the first failed task". In the installed nx 24.1.1, `shared-options.js` lines 95-101 make it false when it is not given and `NX_BAIL` is not `true`, and `completeTasks` in `task-orchestrator.js` (lines 2063-2094) marks the dependents `skipped`, then their dependents. `getRunExitCode` in `run-outcome.js` (lines 31-39) gives 1 for a failed or skipped task.
- DVC 3.67.1: [`dvc repro`](https://doc.dvc.org/command-reference/repro) for `--keep-going`, `--ignore-errors` and the exit status ("otherwise exit with 1"). In [`dvc/repo/reproduce.py`](https://github.com/iterative/dvc/blob/3.67.1/dvc/repo/reproduce.py#L112-L205): the stage is written after it succeeded (line 119), `handle_error` (from line 135), `_reproduce` raises for `on_error == "fail"` (lines 190-191) before its call of `handle_error` (line 193), and the one error at the end (line 204).
- Snakemake 9.27.2: the help of `--keep-going` ([`src/snakemake/cli.py`](https://github.com/snakemake/snakemake/blob/v9.27.2/src/snakemake/cli.py#L792-L799) lines 792-799) and the exit status ([line 2405](https://github.com/snakemake/snakemake/blob/v9.27.2/src/snakemake/cli.py#L2405)); without it, the scheduler stops on an error ([`job_scheduler.py`](https://github.com/snakemake/snakemake/blob/v9.27.2/src/snakemake/scheduling/job_scheduler.py#L241) line 241).
- cargo: [`cargo build`](https://doc.rust-lang.org/cargo/commands/cargo-build.html) for `--keep-going` and the exit status ("101: Cargo failed to complete"); "1 job failed" and "jobs failed" in [`job_queue/mod.rs`](https://github.com/rust-lang/cargo/blob/0.92.0/src/cargo/core/compiler/job_queue/mod.rs#L1235) from line 1235, at 0.92.0.
- Buck2: [`buck2 build`](https://buck2.build/docs/users/commands/build/), the text of `--fail-fast` and `--keep-going`, and its exit codes in [`exit_code.rs`](https://github.com/facebook/buck2/blob/main/app/buck2_error/src/exit_code.rs).
- Gradle: [`--continue`](https://docs.gradle.org/current/userguide/command_line_interface.html), "Gradle outputs each of the encountered failures at the end of the build". At 9.9.4: [`ExecutionResult.java`](https://github.com/gradle/gradle/blob/v9.9.4/subprojects/core/src/main/java/org/gradle/internal/build/ExecutionResult.java#L218-L223) lines 218-223 give a single `RuntimeException` as itself, and [`MultipleBuildFailures`](https://github.com/gradle/gradle/blob/v9.9.4/subprojects/core/src/main/java/org/gradle/execution/MultipleBuildFailures.java) otherwise; [`ProcessCompleter.java`](https://github.com/gradle/gradle/blob/v9.9.4/platforms/core-runtime/launcher/src/main/java/org/gradle/launcher/bootstrap/ProcessCompleter.java#L26) line 26 exits with 1.
- Turborepo: [`--continue`](https://turborepo.com/docs/reference/run), with its three values and "the highest exit code value encountered during execution".
- Kubernetes: [Failure policy](https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/#failure-policy) of an admission webhook.
- Airflow: [the states of a task](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/tasks.html), with `upstream_failed`.
- [`AggregateError`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AggregateError): "when multiple errors need to be reported by an operation".

Measured on Node 26.15.0:

- With the package before this change: a stage whose output was deleted wrote the recorded bytes again and threw. The next run gave `skip`. When it wrote other bytes and threw, the next run started it again (point 7).
- With the package before this change, 8 stages and a host that stops at the first `done`, 10 runs with stages of 20 ms: `break` and `take(2)` started no other stage, `find` started 1 more, `filter` for the `done` events 2 more, and `filter` for that one event, then `take(1)`, all 7 others.
- With the package as built (2026-12-25), 8 stages, 3 runs for each host, under `stop` at the first `done` and under `keep-going` at the first `failed`, the same counts: `break` and `take(2)` started 1 stage, `find` 2, and `filter` for that one event, then `take(1)`, all 8. A second run in the same turn as the `break` was a `PipelineBusyError`: the run behind the stream ends after the check of the next stage.
- With a small generator behind `Readable.from`, which is how `run` makes its stream: a `break` at `failed` ends the generator before the next stage's work and runs its `finally`. When the generator throws after its last event, the host still reads each event first.
- With a class made from the design: a class field `errors` without `declare` is `undefined`, and with `declare` it holds the list. `report` gave the count and one line for the stage when its cause was a `PipelineBusyError`, and `unexpected` with every stack when the cause of the one stage, or of one of two, was a `TypeError`.

The signatures were type-checked against the package's own `EventStream`, `RunEvent` and `StageFailedError`: an exhaustive `switch` on `RunEvent` takes each event of a `stop` run, and `'upstream-failed'` there is an error.

The tests are in `src/run.test.ts`, through `Pipeline`, and the ones of `report` are in `src/errors.test.ts`:

- under `keep-going`, a stage that does not read from the failed one runs, and each stage below the failed one, at any depth, gives `upstream-failed` and does not run, also when it was up to date;
- a stage below two failed stages names both, in run order;
- the run ends with a `StagesFailedError` whose `errors` are those of the `failed` events, with one failure as with two, and whose `message` is `1 stage failed` or `2 stages failed`; with no failure it ends with no error;
- without `failurePolicy` and under `stop`, the run gives no `failed` event, ends with the `StageFailedError`, and no later stage gives an event;
- a type test: an event of a `stop` run has no type `failed` or `upstream-failed`, and a policy that is a variable gives `KeepGoingEvent`;
- the lock after the run has the new entries of the stages that ran and the old entries of the others, and the next run, with the failure repaired, starts the failed stage and the stale ones below it, and no other;
- a failed stage that wrote its recorded bytes again before it threw is skipped by the next run, and one that wrote other bytes runs again (point 7);
- a stage below the failed one gives `cutoff` in the next run when the repaired stage writes the bytes that the lock has;
- a missing declared output is a failure that the run keeps going past, and a code module that does not parse ends the run;
- a stage that reads only the outputs of a held stage runs when a stage above the held one failed, and a manual stage that is a target passes the failure on;
- an abort after a failure ends the run with the signal's reason, and no later stage starts, also when the signal aborts while the last `failed` event still waits in the stream;
- a host that breaks at a `failed` event starts no later stage, and a second run gets the file lock;
- the counts of the eight stages above, for each host and both policies;
- `report` for one and two failures that a person can fix, for one bug, and for one of each.
