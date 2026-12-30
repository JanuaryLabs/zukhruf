# no-current-date is a warning until the repos write their dates as constants

Tests changed on 2026-12-30 (#11984): `config.test.ts` no longer reads the severity of `tests/no-current-date`. `src/severity.test.ts` and `src/composition/config-ownership.test.ts` hold that no shipped config sets it to `warn`, and that exactly one config names it. A rule that the config sets to `off` is not caught.

Amended on 2026-12-24 (#10177) for `Temporal.Now.<member>()`: `Temporal.Now.timeZoneId()` passes. It reads the time zone of the machine and no date, so it does not make a test depend on when it runs. Each other member of `Temporal.Now` reads the clock and is still reported.

Superseded in part on 2026-12-23 for the severity and the end of the message. `tests/no-current-date` is an error in `tests`, its message no longer says that it is a warning, and the entry in zukhruf's `eslint.config.mjs` is gone ([ADR 0031](./0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)).

Status: Accepted 2026-12-23.

Decision-makers: the zukhruf session of 2026-12-23 that built the rule, from the measurements below.

A test that takes its date from the real clock runs with another date each time. It can fail on New Year's Eve or on a leap day, and nobody can run it again as it was. `createdAt: new Date()` and `new TestClock(t, Date.now())` are the usual forms.

Not each read of the date is a problem. Something outside the test, such as a Docker engine or a library that takes no clock, compares with the real time, and then the test must use the real time too. Thus two forms of the rule were measured on 2026-12-23, on random places in the tests of Ezz's repos. An agent that did not write the rule judged each place:

| The rule reports                                 | Correct reports | Places |
| ------------------------------------------------ | --------------: | -----: |
| Each read of the date                            |        34 (74%) |     46 |
| A read that the test uses as it is (a bare read) |        46 (92%) |     50 |

The 50 places of the second row are other places than the 46 of the first, from 8 repos.

## Decision

`tests/no-current-date` is a check under its own key in `tests`, at `warn`, for the test files and the test support. It reports a bare read: `Date.now()`, `new Date()`, `new Date(Date.now())`, `Temporal.Now.<member>()`, and `Date.now` given as a value (`now: Date.now`). The message asks for a constant, or for a clock that starts at a constant.

These pass:

- **A read that the test works with.** A read in arithmetic, in a comparison, in a template literal or under a method call (`Date.now() - 1000`, `new Date().getUTCFullYear()`).
- **A variable that the test measures with.** The test compares it with another time or subtracts it from one, as a measured duration does. A variable that the test only passes on, or only moves by a number, is reported.
- **`Date.now` saved in a variable.** `const realNow = Date.now` saves the function to call it or to put it back, and reads no date. `packages/sqlite/queue/src/testing/date-follows-clock.ts` does this.
- **A local binding named `Date` or `Temporal`.** Names resolve through scope.

zukhruf's own `eslint.config.mjs` sets the rule to `error`. zukhruf wrote its dates as constants on the day that the rule was added (186c542f6), and its lint already fails on a warning in a project that has none left ([root ADR 0017](../../../../docs/adr/0017-lint-fails-on-any-warning-unless-the-project-says-that-it-still-has-some.md)).

## Considered Options

- **Report each read of the date.** One report in four was wrong (the first row of the table). This option was not selected.
- **`error` in `tests` now.** The lint of each repo that has such a date fails on the next update of `@zukhruf/eslint`. Each repo gets a backlog item in place of a fix now. This option was not selected.
- **`off` in `tests`, as `no-captured-assignment` is ([ADR 0007](./0007-no-captured-assignment-is-off-until-the-repos-are-clean.md)).** Then no reader and no agent sees a finding, and new tests repeat it. This option was not selected.

## Consequences

- Each repo that extends `zukhruf/tests` shows the warnings when it installs the release. The lint of a repo that passes `--max-warnings 0` fails.
- `tests` sets the rule to `error` when the repos have no findings. The entry in zukhruf's `eslint.config.mjs` then goes, and so does the end of the message, "This rule is a warning now, and it becomes an error soon."
- The rule misses about a third of the real problems, on purpose: a date moved by a number (`Date.now() - 1000`) also changes with each run.
- Two kinds of report point at a problem outside the test. A disable comment does not help, because `zukhruf/base` turns inline config off (#3530), so the answer is in the code. The code under test reads the real time itself (deepagents `packages/agent/src/runtime/sandbox-idle-stop.docker.integration.test.ts`): give it a clock as an input (root ADR 0004). Or a server compares the date with its own clock, as Postgres does for pg-boss: a constant far enough on the right side of it keeps the claim of the test.
- Two clocks of one test start at the same date. The test "a Pool tells the owners of its waiting job again" of `packages/pool/src/pool-workers.test.ts` gave its owner a fixed date and its Pool the real clock, so the Pool deleted the job as past its retention. Its Pool now has real timers, and its date stands still at the fixed date, as its owner's does (1d84dcefd).
- A test that mocks the global `Date` with `t.mock.timers` is reported for each read. The mock replaces a global of the process, which root ADR 0004 rejects, so the code under test takes a clock instead.
- A read through `globalThis.Date` is not reported.

## Confirmation

- `src/test-files/no-current-date.test.ts` runs each reported form and each form that passes through the rule tester. Each reported case fails with a rule that reports nothing.
- `src/test-files/config.test.ts` proves that the `tests` config gives the rule as a warning.
- On 2026-12-23, before the fixes, the rule reported 64 places in the tests of zukhruf: 60 in `packages/pool`, 2 in `packages/evals`, 1 in `packages/information-filtering` and 1 in `packages/sqlite/queue`.
