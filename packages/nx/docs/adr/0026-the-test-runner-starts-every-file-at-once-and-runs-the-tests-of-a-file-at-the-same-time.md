# The test runner starts every file at once and runs the tests of a file at the same time

Tests changed on 2026-12-30 (#11966): of the test that the plugin refuses the flags, only the case `--test-isolation none` stays.

Status: Accepted 2026-12-01 (backlog #6729).

Changed in part on 2026-12-05 (#6828): the process of each test file waits for a permit of the machine before its tests load, which its run lends it, so at most `os.availableParallelism()` test files run at once across every run of the machine ([ADR 0030](./0030-a-test-file-runs-on-a-permit-of-the-machine-that-its-run-lends-it.md)). This is the limit shared by every run that the change of 2026-12-01 below waited for; the files of a run still start as Node's default allows.

Changed in part on 2026-12-03 (#7062): the blank suite of a batch takes the column after its first test's, not the location of that test. At one shared location, `--test-rerun-failures` gave the suite the pass of its first test and skipped every test of the file ([ADR 0027](./0027-the-test-runner-runs-the-tests-that-failed-in-the-last-run-first-then-every-other-test.md)).

Changed in part on 2026-12-01 (Ezz: "do the stop gap for now, and document why till we find a different solution", #6828): `run.js` no longer passes `--test-concurrency=<number of files>`, so the files of a run start as Node's default allows, `os.availableParallelism() - 1` at once. Every file at once multiplied with the Nx tasks that run at the same time: on a 14-core Mac with 14 Nx tasks it reached a load of about 114 and a watchdog reset, and on CI's 4-CPU runners tests timed out at 300 s and reapers missed their readiness bound. Each run limits only itself, and Node has no limit shared between runs (`--test-concurrency` is per run and refused in `NODE_OPTIONS`, src/node_options.cc:1185 at v26.13.1). The tests of a file still run at the same time through the preload. A limit shared by every run of the machine, sized from its CPUs and free memory, replaces this default (#6828).

Changed in part on 2026-12-02 (the owner's ruling of about 16:50, the smallest change that keeps the rest of this decision, #6828): the tests of a suite run at most `os.availableParallelism()` at once, which respects a container's CPU limit. The stand-in gives Node that number for its blank suite of a file's top-level tests and for every `describe`, `suite`, `test` or `it` whose options say `concurrency: true`; test files keep `concurrency: true`, which the lint rule `no-serial-tests` asks for, and nested suites without the option inherit the number. Unbounded, the pool's `pool-workers.test.ts` started its ~140 tests at once in `node:lts` with `--cpus=4` (about 400 threads, 120 child processes, 7.3 GB RSS), ended 2-3 bodies in 270 s and never exited; with 4 per suite it exited in 3 of 3 runs, with 177-180 passing (CI run 46826590490 waited 3 h). The files of a run stay at Node's default and Nx's parallelism is unchanged; a limit shared by every run of the machine stays the answer (#6828).

Decision-makers: the owner, who chose "every test of a node:test file runs concurrently by default, applied by the runner, with no edits to test files; maximum parallelism, no exceptions" (2026-12-01); the zukhruf session f513a527, which probed the preload and ruled that nested suites inherit the concurrency.

`node --test` runs `os.availableParallelism() - 1` files at once, and the tests of a file one at a time. A file runs its tests together only when its author writes `{ concurrency: true }` on a suite. The owner wants the hefty devbox used and no test written serial by accident (#5975, #6729).

Node gives no switch for the tests of a file:

- The root test of each file takes no concurrency option (`lib/internal/test_runner/harness.js:339-351`, v26.13.1).
- No CLI flag reaches it. `--test-concurrency` counts files, and `--test-isolation=none` runs every file in one process, where the files share their globals.

## Decision

The runner of the test target, `src/test/scripts/run.ts`, starts the test process with two more flags:

1. **`--test-concurrency=<the number of test files of the run>`.** The runner expands the selection, or the files that the run names, with `fs.glob` from the project root. Node takes only a number: it ignores `Infinity` and `true`.
2. **`--import=<concurrent-tests.js>`.** Node passes it on to the process of each test file. The preload registers a resolve hook (`module.registerHooks`) that gives `concurrent-node-test.js` to each importer of `node:test` but that module itself: ES modules, `require()` and TypeScript files alike. That module declares each synchronous batch of top-level `test()` and `describe()` calls, up to the next `setImmediate`, inside one suite with `concurrency: true`. Nested suites and subtests inherit it.

Details that keep the reports the same:

- **The parent is a suite named a blank.** A parent test would hide its children from `--test-name-pattern`. Node trims the joined names that it matches a pattern against, so `^group gamma$` still selects `gamma` in `group`.
- **Each declaration goes through a function compiled at the caller's file, line and column** (`vm.compileFunction`). Node takes the location of a test from the frame that calls `test()`; without this, every test of every file has the stand-in's location in the spec report, in the JUnit `file` attribute and in the keys of `--test-rerun-failures`.
- `skip`, `todo`, `only` and `expectFailure` keep their meaning, the done-callback form keeps working (the body keeps its `length`), and a top-level `await test()` waits for the suite of its batch.
- The plugin refuses `--test-concurrency` and `--test-isolation=none` in its `flags` option, so the graph fails instead of a repo turning the rule off.

## Considered Options

- **A lint rule that wraps each file in `suite(..., { concurrency: true })`, with an autofix.** It edits about 1,350 test files in 8 repos, and a new file is serial until lint runs. The owner chose the runner default.
- **Force `concurrency: false` inside each top-level suite**, as the first probe did. Plain `describe` blocks stay serial, which is what the rule forbids. A test that shares state with a sibling is fix work (#6308).
- **`--test-isolation=none`.** One process for all files: globals, `process.env` and module state are shared between files, and the tests of a file still run one at a time.

The leaders make concurrency a default or a lint rule, not an opt-in per test: Vitest `sequence.concurrent`, Go `t.Parallel()` with the `paralleltest` linter, Jest `test.concurrent`.

## Consequences

- Tests that share state with a sibling test or file fail now. Each gets fixed (#6308); no flag turns the rule off.
- The JUnit `classname` gains a blank level: `" "` for a top-level test, `" .group"` inside `group`.
- A snapshot key gains the blank parent as a prefix, so a committed `.snapshot` file needs a rewrite (`--test-update-snapshots`).
- A per-test timeout also counts the time a test waits for CPU-bound siblings.
- A top-level `await` splits a file into batches: the batches run one after the other.
- The spec report shows one more suite per batch, and the summary counts it in `suites`.
- Node fails a suite whose `expectFailure` test `--test-only` filters out (v26.13.1). Under the runner each top-level test is in a suite, so `--test-only` with a top-level `expectFailure` test fails the run. This is a Node bug to report upstream.
- Node's own gaps, worth reporting: no concurrency option for the root test of a file, and `timeout: Infinity` on a suite makes its nested suites time out at `--test-timeout`.

## Confirmation

`src/test/run.test.ts` runs the runner on fixture files: tests that each wait until every test of the run has started pass only when they all run at once (top-level, inside a `describe`, inside a nested `describe`, and across more files than the machine has CPUs); `--test-name-pattern` selects the same tests; the modifiers count as plain `node --test` counts them; a failing test fails the run with exit code 1 and names its own line. `src/test/plugin.test.ts` checks that the plugin refuses the flags.
