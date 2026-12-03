# The runner runs the affected files first and never skips a file

Status: Proposed 2026-12-03 (backlog #7062).

Decision-makers: the zukhruf session c0ef1e38, from the probes and leaders below. The owner asked why the first proposal needed its own target (2026-12-03); that question removed it.

While you fix a red project, each run of the whole project waits for every test file, also the files that passed and that your change does not reach. Node has one feature for this, `--test-rerun-failures=<file>`, and it has three traps. Probes on Node v26.13.1, 2026-12-03:

- **A test that you break in place does not run, and counts as a pass.** After a run where all four tests passed, a `throw` added on the line of one test gave `ℹ tests 4 ℹ pass 4 ℹ fail 0 ℹ skipped 0` and exit code 0. Node keys a test by its file, line and column, and it reports a test that it did not run as passed.
- **A test that moves can take the pass of another test.** With one line added above, the broken test moved to the line of a test that had passed, and it did not run. The Node docs warn of this: "changing the order of test execution or the location of a test can lead the test runner to consider tests as passed on a previous attempt."
- **Nx can replay a partial pass.** Nx puts the words after `--` in the hash of a task (`hashCommand` in `nx/dist/src/hasher/task-hasher.js`, Nx 24.0.6) and caches only exit code 0 (`shouldCacheTaskResult`). With the state file deleted, the same command on the same files printed `[local cache]`, and Node did not run.

The leaders split on what to do with a test that nothing changed for:

- **Skip it:** Go's test cache, Vitest `--since-last-run`, `@useblacksmith/vitest`.
- **Run it after the failures:** pytest `--ff`.

In zukhruf a commit is a release. The release does not wait for CI, and no hook runs the tests (root ADR 0007, AGENTS.md). The local gate is the only test run before npm gets a commit. A file that a selection skips by mistake ships a broken release.

## Decision

With a record, the runner runs each test run in two phases:

1. **The first phase** runs the affected files (ADR 0003). When one fails, the run stops, and its exit code is the one of the first phase.
2. **The second phase** runs every other test file. Its exit code is the one of the run.

Each test file runs once in a run. A pass always means that every test file ran on the code of the run. Without a record, the run has one phase with all files, as before.

## Considered Options

- **Skip the files that are not affected,** as Go, Vitest `--since-last-run` and `@useblacksmith/vitest` do. A file whose input is outside the record (ADR 0004) can pass by mistake, and in zukhruf that pass ships.
- **Node's `--test-rerun-failures`.** The three traps above. The runner refuses the flag.
- **Run the failures first, then all files again.** The failed files run twice on the run where the fix works. The time of an extra `node --test` process is small (see Confirmation), but the failed files are often the slowest: the SQL Server tests of `mutex` took 22 s to 48 s each in CI.
- **One run with the affected files first in the list,** as pytest `--ff` does. Node's CLI sorts the files it gets, so the order needs `run({ files })` of `node:test`, which keeps the given order. With 13 files or fewer at once (`os.availableParallelism() - 1` on a 14-core Mac), all files start together, so the order changes nothing for `checkpoint` (7 test files), `schema-drift` (3) or `tcc` (5). It stays the later form of this decision: one `run()` call with the affected files first and an abort on their first failure removes the wait between the phases.

## Consequences

- While a project is red, the run shows only the failures of its affected files. A failure that your change cannot reach shows on a later run.
- The second phase starts only when the slowest file of the first phase ends, so some of the parallel slots wait.
- Each extra `node --test` process costs its start and the global setup.
- The first phase can only make a run red. The decision of a green run is always the one of a run of every file, so the Nx cache of the target stays correct.

## Confirmation

- The probes above: Node v26.13.1 and Nx 24.0.6, 2026-12-03, in scratch folders of the session.
- The cost of one more phase: `nx run mutex:test --skip-nx-cache --exclude-task-dependencies -- --test-name-pattern='^no test has this name$'` (43 test files, the Docker global setup, no test selected) took 2 s and 3 s of wall time in two runs; Node reported 1310 ms and 1298 ms.
- The file order: `node --test b.test.mjs a.test.mjs` started `a` first; `run({ files: [b, a] })` started `b` first, with a concurrency of 1 and of 2.
- The leaders: `go help test` (go1.24.0); Vitest [cli.md#L280-L296](https://github.com/vitest-dev/vitest/blob/fe3a7b275625b7eac1916274726d0a8f3ca98095/docs/guide/cli.md#L280-L296); pytest [cacheprovider.py#L503-L511](https://github.com/pytest-dev/pytest/blob/f0b067d1921ab1fcb96aa484aa9ce0574e1fe8c0/src/_pytest/cacheprovider.py#L503-L511); `@useblacksmith/vitest` 0.7.2, README "How it works".
