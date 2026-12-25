# The test runner runs the tests that failed in the last run first, then every other test

Changed in part on 2026-12-25 (#10741) for Windows: the console gives a Ctrl-C to the runner and to the test process, so the runner passes nothing on. A signal of `@zukhruf/process` ends the test process at once there, before it can report ([process ADR 0021](../../../process/docs/adr/0021-on-windows-a-run-and-a-start-share-one-start-with-no-keeper-and-a-stop-kills-the-process-tree-at-once.md)). As in point 2 of the Decision, no second run starts, and the runner ends as the test process ended. It was not run on Windows (backlog #6161).

Status: Accepted 2026-12-03 (backlog #7062).

Changed in part on 2026-12-03 (#7062): a run with `--test-randomize` or `--test-random-seed` is one run of every test, and the state waits for the next run. Node refuses a random order beside `--test-rerun-failures` (`ERR_INVALID_ARG_VALUE`, v26.13.1), so with b4fc73ed every randomized run of a test target failed before its first test. Of the 15 test flags probed beside `--test-rerun-failures`, only these two are refused.

Changed in part on 2026-12-17 (#9098): the state only orders. A red first run no longer ends the run: the second run follows it, pass or fail, and runs every test that did not pass in the first. A red first run used to be the whole run, and its spec summary and JUnit report counted every test that the state held as passed: in agent-plugin's shell-guard, a run after a red run of another session ran 1 test and reported 660 that never ran as passed (backlog #9098). The state is shared by every session of a checkout, so one session's red run decided which tests another session's gate ran. Jest (`@jest/test-sequencer` `sort`), Vitest (`BaseSequencer`) and pytest's `--ff` order the last failures first and run every test; only an option the caller names (Jest `--onlyFailures`, pytest `--lf`) runs the failures alone, and pytest reports the others as deselected, never as passed. The cost: a test that still fails runs in both parts, and a red loop runs every test again, as point 2 of this decision avoided.

Decision-makers: the owner, who asked for a search over Node's own test flags before any package of our own (2026-12-03: "try a combination of them and see if actually there is a way to fix this without having us to hand roll another package yet"), then chose this design in `@zukhruf/nx` over a new package `@zukhruf/test-runner`, a state for every project over a state that a repo turns on, and a refusal of `--test-rerun-failures` over passing it to Node (2026-12-03); the zukhruf session c0ef1e38, which ran the search and found the key fault of the blank suite.

While you fix a red project, each run waits for every test again, also the ones that passed. Node has one feature for this, `--test-rerun-failures=<file>`: it keeps the tests that passed and runs only the others. Alone it gives a false green. Probes on Node v26.13.1:

- **A test that you break in place does not run, and counts as passed.** Node keys a test by its file, line and column, and it reports a test that it skips as passed (`ℹ tests 4 ℹ pass 4`, exit code 0).
- **A test that moves can take the pass of another test.** The Node docs warn of it: "changing the order of test execution or the location of a test can lead the test runner to consider tests as passed on a previous attempt."
- **Nx can replay a partial pass.** Nx puts the words after `--` in the hash of a task and caches only exit code 0 (Nx 24.0.6, `hashCommand` in `hasher/task-hasher.js`, `shouldCacheTaskResult` in `tasks-runner/task-orchestrator.js`).

The search ran 8 ways to combine Node's flags against 9 scenarios, with plain files and with the preload of ADR 0026. A combination scored a scenario only when its exit code was right and, when green, every test had run:

| Combination                                                           | Score   | Green without every test | Tests run twice           |
| --------------------------------------------------------------------- | ------- | ------------------------ | ------------------------- |
| `node --test`                                                         | 9/9     | none                     | 0                         |
| `--test-rerun-failures` alone                                         | 1/9     | 8 scenarios              | 0                         |
| the same, with the state deleted after a green run                    | 6/9     | 3 scenarios              | 0                         |
| the failures first, then every test again                             | 9/9     | none                     | 3                         |
| the failures first, then the tests that did not pass in the first run | 8/9     | 1 scenario               | 0                         |
| **the same, with the suites taken out of the second state**           | **9/9** | **none**                 | **0**                     |
| `--test-name-pattern` of the last failures, then every test           | 9/9     | none                     | 3                         |
| `run()` with the failed files first, one run                          | 9/9     | none                     | 0 (no failure goes first) |

The second state must lose its suites because Node skips every test of a suite that passed. The preload puts every top-level test in a suite, so without the filter one fixed test let a broken sibling pass.

The search found one more fault, in the preload. The blank suite of a batch took the location of its first test. Node gives two things at one location a counter, `:(1)`, and it counts in two orders: in the order they are built when it reads a state (`lib/internal/test_runner/test.js:805-813`, v26.13.1), and in the order they report when it writes one (`lib/internal/test_runner/reporter/rerun.js`). The suite is built before its first test and reports after it, so a state that held the first test's pass made the suite skip every test of the file: a false green.

## Decision

The test runner takes `--failed-first=<file>`, and the plugin gives each project its own file, `{workspaceRoot}/node_modules/.cache/@zukhruf/nx/test/<project root>/failed-first.json`.

1. **No file, or a file that is not a state that Node wrote:** one run of every test, with `--test-rerun-failures` on a copy of its own.
2. **A file:** the first run runs the tests that did not pass in it, with `--test-rerun-failures` on a copy of it. A signal that the runner passes on during that run ends the runner with it.
3. **Then, pass or fail,** a second run gets a state of only the tests (not the suites) that passed in the first run, so it runs every other test. Its exit code is the one of the run, unless it passes after a red first run: then the first run's (#9098).
4. **A red run keeps its passes in the file,** as one attempt, by a rename. **A green run deletes the file,** so the run after it is one run of every test.
5. Each run reads and writes copies of its own, named by its process id, beside the file. Two runs of one project at the same time change only the order of each other.
6. **The runner refuses `--test-rerun-failures`** in either form, with exit code 2 and a message that names `--failed-first`.
7. **The blank suite of a batch takes the column after its first test's,** inside the name that the test's call starts with, where no other call starts (ADR 0026).

## Considered Options

- **A package `@zukhruf/test-runner` with a recorder** of the modules, files and child processes of each test file, which would also run first the tests that read changed code. Node's own flags covered the fix loop, so the package is not needed now. The design is in commit 35443e09 (removed in 1ca76c3e).
- **`--test-rerun-failures` alone, or with the state deleted after a green run.** 1/9 and 6/9 in the search.
- **The failures first, then every test again, or by name pattern.** 9/9, but the tests that the fix made pass run twice, and names can collide.
- **One `run()` with the failed files first.** 9/9, but no failure goes first when a project has 13 test files or fewer, because they all start at once.
- **`--watch`.** Node's only own change detection: after an edit of a source, it ran only the test that read it. It works inside one process that stays, and it missed a module that only a child process loads and a file read with `fs`.

## Consequences

- Each run runs every selected test. A test that passes in the first run runs once; a test that fails in it runs again in the second (#9098).
- A run with a state prints two spec summaries. The first lists the tests it has not run yet as passed on attempt 0; the second and its JUnit report hold each test's result of this run, so `test-results.xml` is whole.
- A test that your change breaks elsewhere fails in the second run, not the first.
- A run with a state starts one more test process. For `mutex` (43 test files, the Docker global setup), a run with no test selected took 2 s and 3 s.
- The report of a blank suite names the column after its first test's.

## Confirmation

- The search: 8 combinations x 9 scenarios, plain and with the preload, Node v26.13.1, 2026-12-03, in a scratch folder of the session.
- The tests in `src/test/run.test.ts` that start with "with --failed-first" and "--test-rerun-failures", and the test "a red run keeps its failure for the next run of its own project, outside the files of the project" in `src/test/plugin.test.ts`.
- Before the preload's column change, the two tests with top-level tests failed: the second run skipped the broken test and passed.
