# A test does not wait a fixed real time, a warning until the repos wait on events and clocks

Tests changed on 2026-12-30 (#11984): `config.test.ts` no longer reads the severity of `tests/no-sleep`. `src/severity.test.ts` and `src/composition/config-ownership.test.ts` hold that no shipped config sets it to `warn`, and that exactly one config names it. A rule that the config sets to `off` is not caught.

Superseded in part on 2026-12-23 for the severity: "at `warn`" in the decision, the option "`error` in `tests` now", and the first two consequences. `tests/no-sleep` is an error in `tests`, its message no longer says that it is a warning, and the entry in zukhruf's `eslint.config.mjs` is gone ([ADR 0031](./0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)).

Status: Accepted 2026-12-23.

Decision-makers: Ezz, on the rule and on the replacements: "instead of sleeping it should rely on events. push based", "no helpers", "learn from the leaders", and "rules are better than items or instructions"; and on how strict it is: no exceptions, and the designs are fixed first ("take one by one. zoom out and shift left. I don't mind big refactoring as long as it aligns with leaders"). The zukhruf session of 2026-12-23 on the rest, from the measurements below.

`await sleep(50)` in a test guesses how long something takes. When the time is long, each run pays for it. When it is short, a busy machine breaks the test. When the test sleeps to see that nothing happens, a busy machine makes it pass: the wrong event comes after the sleep.

The rule must have an exact answer. "Is this wait justified?" has none: on 2026-12-23 a judge read 40 random waits and called 13 of them justified. Research into the leading tools then looked at the same 40 places, and 37 of them have a way without a sleep:

| Way without a sleep                                                 | Places of 40 |
| ------------------------------------------------------------------- | -----------: |
| An event or a promise that exists today                             |           10 |
| An event that the code under test does not publish yet              |            9 |
| A clock as an input, where the test gives `globalThis` now          |           10 |
| No wait is necessary                                                |            4 |
| `clock.tick(0)` alone                                               |            2 |
| A poll with `waitFor`                                               |            2 |
| None: the wait is on a clock or a duration that the test cannot set |            3 |

The research read the 40 tests. It did not write the replacements.

A second judge then read 40 other places, with more tests of containers, databases and other programs. For 22 of them the design of that day gave no way. Each of the 22 was read one by one, and each had a way once the test asked another question or the package took its clock as an input. So "no way" is a finding about a design, not a reason for an exception.

All waits of zukhruf were then replaced. In these five projects a first look had found no way:

| Project                  | What a sleep waited for                   | What the test reads now                                                                   |
| ------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `@zukhruf/sqlite-open`   | an owner in another process meets a lock  | SQLite's authorizer sees `BEGIN EXCLUSIVE`, which comes only after `SQLITE_BUSY`          |
| `@zukhruf/sqlite-notify` | a thread waits inside SQLite              | the thread has no idle time: `worker.performance.eventLoopUtilization()`                  |
| `@zukhruf/sql`           | the pool of mssql keeps a connection 35 s | an order: a connection that may idle 1 ms ends while one that may idle 20 s is still open |
| `@zukhruf/chaos`         | no byte crosses a proxy                   | a recording toxic before and behind the one under test                                    |
| `@zukhruf/docker-reaper` | a reaper runs for 10 s                    | a fake clock, which `DockerOwner` takes as an input now                                   |

"Does this test wait a fixed time on the real clock?" has an exact answer, and the rule asks that.

## Decision

`tests/no-sleep` is a check under its own key in `tests`, at `warn`, for the test files and the test support. It reports a promise of a timer on the real clock:

- `setTimeout(ms)` and `scheduler.wait(ms)` of `node:timers/promises`, under any local name.
- `new Promise((resolve) => setTimeout(resolve, ms))` in any spelling: a promise that only a timer settles.
- `delay(ms, { clock: globalThis })` of `@zukhruf/async`. The same call with another clock passes.

It reports the promise where it is made, also when the code returns it or calls `.then(…)` on it: a fake that answers after `sleep(20).then(…)` waits the same fixed time. Thus a helper that gives a sleep another name is reported in the helper.

These pass: a timer of a clock that the test gives, `setImmediate`, code in a string, a timer whose callback ends something (such as a hung child), and a promise that something else can settle before the timer, such as an abort. There the timer is a limit.

### The order of the replacements

The message gives them in this order. A test takes the first that fits.

1. **An event that the code under test publishes, or a promise that the fake opens.** Node, undici, Go's `httptrace` and Rust's `tracing` publish what they do for operators, and tests listen to the same events. A fake that must be slow waits on a promise that the test opens.
2. **`await clock.tick(0)` of a `TestClock`**, to see that nothing more happens. It returns when the promise work of this process and the targets attached to the clock have run. This is `synctest.Wait` of Go, `wait_all_tasks_blocked` of Trio and anyio, and `runCurrent` of Kotlin. It does not see work on a socket or in another process; Go does not either.
3. **A `TestClock` that the code takes as an input** ([root ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md)), as `FakeTimeProvider` of .NET and `TestClock` of Effect.
4. **`waitFor` of `@zukhruf/testing/async`** for a fact that nothing pushes, such as the lock wait of another database session.

There is no helper for a sleep. A helper gives the guess another name.

### One place gives one finding

- **`tests/no-sleep-poll-loop` owns a sleep in a poll loop.** Its message names the one replacement, `waitFor`, it is an error already, and its finding is the loop, which goes as a whole. `tests/no-sleep` asks that rule whether it reports the loop. A loop that it does not know, such as `for … of` or a timer with another name, is a finding of `tests/no-sleep`.
- **A timer in `Promise.race` is a finding of `tests/no-sleep`**, in place or from a variable. [ADR 0013](./0013-no-timer-race-allows-a-race-against-a-timer-only-when-it-asserts-that-the-timer-won.md) let a race pass when its test asserts that the timer won, such as `Promise.race([waiting, delay(500, 'pending')])`. That race never fails on a busy machine, but it passes there on broken code too, because what must not happen comes after the timer. Ezz decided on 2026-12-23 that it is reported ("Yes, report them too"). `tests/no-timer-race` stays for another fault: a race that gives the test a limit of its own. A race with both faults has both findings.

### No event for a caller that waits for a mutex

An event for a waiting caller of `@zukhruf/mutex` was looked at on 2026-12-23 and judged too costly: only each lock store knows that a caller waits, so each store must publish it. The count `waiting()` of a first-come store ([mutex ADR 0045](../../../mutex/docs/adr/0045-a-first-come-lock-store-counts-the-callers-that-wait-behind-the-holder-of-a-key.md)) is what the leaders have. The isolation tester of Postgres and the `ReentrantLock` test of Java both ask again and again whether a caller waits. A test does the same with `waitFor` on `waiting()`.

## Considered Options

- **`node-test/no-sleep-in-test` of `eslint-node-test`,** which the package has already. It was run on the same files. It reports 37 places, and 34 of them are among the 191 of `tests/no-sleep`; the other 3 are races. It reads only the body of a test that is imported from `node:test`, so it does not see a test of `@zukhruf/parameterized-test`, a fake, a helper or `src/testing`. It also reports a sleep in a poll loop a second time. This option was not selected.
- **Report only a sleep that is not justified.** The judge needed the whole test, and often the code under test, to decide. This option was not selected.
- **Report only an awaited sleep.** The sleep of a fake is then not seen, and `const settle = () => sleep(100)` is a way around the rule. This option was not selected.
- **A named helper for a wait that is necessary.** Ezz: "no helpers". This option was not selected.
- **`error` in `tests` now.** The lint of each repo that has such a wait fails on the next update of `@zukhruf/eslint`. This option was not selected.

## Consequences

- Each repo that extends `zukhruf/tests` shows the warnings when it installs the release. The lint of a repo that passes `--max-warnings 0` fails.
- In zukhruf the rule is an error since 2026-12-23, in the `eslint.config.mjs` of the repo: its 138 places are gone, and none of its test files has a finding. `tests` sets the rule to `error` when the other repos that extend it have no findings. The end of the message, "This rule is a warning now, and it becomes an error soon.", then goes.
- There is no exception, also not with a reason, and `zukhruf/base` turns inline config off (#3530). A test that has no way without a sleep shows a gap in a design: a package hides its clock, or the test asks a question that only time can answer. Fix that first. For a clock that is not ours, such as the one of the Docker engine or of SQL Server, ask that clock with `waitFor`, or prove an order in place of a duration.
- `sleep(0)` is reported: Node waits at least 1 ms for it. Use `setImmediate()` of `node:timers/promises` for one turn of the event loop.
- The rule does not see `setTimeout(latch.resolve, ms)` on a promise of `Promise.withResolvers()`, a timer that a dynamic import gives, `delay` with a variable that holds `globalThis`, or a timer that does a step of the test, such as `setTimeout(() => controller.abort(), 10)`.

## Confirmation

- `src/test-files/no-sleep.test.ts` runs each reported form and each form that passes through the rule tester. Each reported case fails with a rule that reports nothing.
- `src/test-files/config.test.ts` proves that the `tests` config gives the rule as a warning.
- On 2026-12-23, the rule alone reported 191 places in 62 files at zukhruf 74e2a317e and elt 89931a43:

| Form                                                | zukhruf | elt |
| --------------------------------------------------- | ------: | --: |
| `setTimeout(ms)` of `node:timers/promises`, awaited |     105 |  50 |
| The same, returned or with `.then(…)`               |      20 |   0 |
| `new Promise` that only a timer settles, awaited    |       9 |   3 |
| The same, returned                                  |       4 |   0 |
| `scheduler.wait(ms)`                                |       0 |   0 |
| `delay(ms, { clock: globalThis })`                  |       0 |   0 |
| All                                                 |     138 |  53 |
| Not reported: a timer in `Promise.race`             |       8 |   8 |
| Not reported: a sleep in a poll loop                |       0 |   0 |
