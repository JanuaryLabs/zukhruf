# @zukhruf/test-runner

> **Design for review (backlog #7062).** This folder holds the API on paper. No code exists yet. The runner moves here from `@zukhruf/nx/test` only after the owner rules on this paper.

`@zukhruf/test-runner` runs the `node:test` files of a project. It starts each test file in its own process, as `node --test` does, and it runs the tests of a file at the same time. When you give it a record, it also remembers the result of each test file and what the file read. The next run then starts the **affected files** first: the files that failed, the new files, and the files that read code that changed. When they pass, it runs the other files. Each file runs once, so a pass always means that every file ran.

The runner needs no Nx. `@zukhruf/nx` starts it for the `test` target of each project.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install --save-dev @zukhruf/test-runner
```

In a project without Nx, call the `test-runner` bin from the `test` script. Give the test files as globs, and give the record a path:

```json
{
  "scripts": {
    "test": "test-runner --record=node_modules/.cache/test-runner.json --selection=\"src/**/*.test.ts\""
  }
}
```

In a workspace with `@zukhruf/nx`, nothing changes for you: `nx run <project>:test` starts `test-runner` with a record for each project (see [Who uses it](#who-uses-it)).

## Run the tests of a project

`test-runner` starts `node --test` with each word that it does not own, then the test files last. It owns three kinds of word:

| Word                                                                                     | What it does                                                                                  |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `--selection=<glob>`                                                                     | One glob of test files. Give one for each folder that has test files.                         |
| `--record=<file>`                                                                        | The path of the record. Without it, the run keeps no record and runs every file in one phase. |
| A word that does not start with `-` and ends with `.test.{ts,mts,cts,js,mjs}`, or a glob | Names test files. Then the run takes only these files, and the selection goes.                |

Each other word goes to Node in its order, for example `--test-name-pattern=login`, `--test-timeout=300000` or a reporter. The files come last, because Node reads a flag after a file as one more file pattern.

A glob that matches no file gives exit code 0. Thus a wrong narrowing passes with no test.

These rules move unchanged from `@zukhruf/nx` (its README, "Run one file or one test").

## Run the tests of a file at the same time

The runner preloads a module into each test file. The module declares the top-level tests of each file inside one suite that runs its tests at the same time, at most `os.availableParallelism()` at once. The files of a run start as Node's default allows, `os.availableParallelism() - 1` at once. This decision moves from `@zukhruf/nx` ADR 0026 with its reports and its limits, unchanged.

## Run the affected files first

Give a record, and the runner splits each run in two phases:

1. **The first phase** runs the affected files. When one of them fails, the run stops with that failure.
2. **The second phase** runs the other test files. It starts only when the first phase passes.

Each test file runs once. A file that was not affected passed in its last run, and nothing it read has changed since then. The runner still runs it in the second phase, because something outside the record can change its result (see [What the package does not do](#what-the-package-does-not-do)).

A test file is affected for one of these reasons ([ADR 0003](./docs/adr/0003-a-test-file-is-affected-when-it-has-no-pass-or-something-it-read-changed.md)):

| Reason                        | When                                                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `no record`                   | The record has no finished run of the file: a new file, a first run, or a file that a run stopped before its end. |
| `failed last time`            | The last finished run of the file failed.                                                                         |
| `read changed code: <path>`   | The file, a module it loaded, or a file it read with `fs` has another blob hash now, or is gone.                  |
| `changed package: <name>`     | A package that it loaded has another version now, or is gone.                                                     |
| `global file changed: <path>` | A file of the runner or the global setup changed. Every file is affected.                                         |
| `run key changed`             | The Node version, the platform, the CPU type, `DOCKER_HOST` or `DOCKER_CONTEXT` changed. Every file is affected.  |

The run prints the affected files with their reasons before the first phase. The text below is the planned format, not the output of a run:

```text
test-runner: 3 of 43 test files are affected
  src/lock-stores/processes.test.ts       failed last time
  src/lock-stores/sqlserver.test.ts       read changed code: src/lock-stores/sqlserver.ts
  src/lock-stores/holder-check.test.ts    read changed code: src/lock-stores/sqlserver.ts
```

Without a record, or with a record that every file passes, the run has one phase only.

## Find the failures that no code change explains

A test file that fails in the second phase passed in its last run, and nothing it read changed. Thus the code is not the cause. The run names each such file after its end ([ADR 0006](./docs/adr/0006-a-failure-in-the-second-phase-is-a-failure-with-no-code-change.md)). The text below is the planned format:

```text
test-runner: 1 failure with no code change
  src/databases/sqlserver.integration.test.ts
    It passed in its last run, and nothing it read changed. The cause is an input outside
    the record (a Docker image, a program that is not Node, a file the global setup reads)
    or a flaky test.
```

## What changes in the reports

- **A run with two phases prints two spec summaries**, one for each phase.
- **The JUnit report is one file.** Each phase writes its own report. The runner joins them into the `--test-reporter-destination` of the `junit` reporter, with the `<testsuite>` elements of the first phase first.
- **The exit code is the one of the phase that decided the run**: the first phase when it fails, else the second phase.

## Errors

The runner refuses these words before it starts a test. It prints the reason and exits with code 2:

| Error                                         | When                                                                                                                                                                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--test-rerun-failures`                       | Always. The runner owns the order of the files. Node's rerun state keys a test by its line, so a test that you edit or move can take the pass of another test ([ADR 0002](./docs/adr/0002-the-runner-runs-the-affected-files-first-and-never-skips-a-file.md)). |
| `--test-shard` with `--record`                | A shard of a run with two phases splits each phase differently from the plain run. Sharding with a record comes later (#6064).                                                                                                                                  |
| `--test-concurrency`, `--test-isolation=none` | Always. The runner owns how many test files start at once, and the tests of a file run at the same time (moved from `@zukhruf/nx` ADR 0026).                                                                                                                    |

A record that the runner cannot read, or a record of another format version, counts as no record. The run prints a warning and runs every file in one phase.

## What the package does not do

- **It never skips a test file.** A file that is not affected still runs, in the second phase. In zukhruf, the local gate is the only test run before npm gets a commit, so a wrong skip would ship (root ADR 0007, [ADR 0002](./docs/adr/0002-the-runner-runs-the-affected-files-first-and-never-skips-a-file.md)).
- **It sees only what Node processes of a test file load and read.** A Docker image, the state of a database server, a program that is not Node, and a file that the global setup reads are not in the record. A change there affects no file, and the file runs in the second phase ([ADR 0004](./docs/adr/0004-a-recorder-runs-in-every-node-process-of-a-test-file.md)).
- **It does not choose tests inside a test file.** The test file is the unit, because the tests of a file run at the same time. A file takes about as long as its slowest test.
- **It does not shard a run with a record** (#6064).
- **It does not limit the test files of all the runs of a computer.** Each run limits only its own files (#6828).

## Who uses it

| Consumer      | How                                                                                                                                                                                                                                                         | Record       |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `@zukhruf/nx` | The `test` target starts `test-runner` with `--record={workspaceRoot}/node_modules/.cache/@zukhruf/test-runner/<project>.json`. The plugin lists the runner as an input of the target, so a change to the runner changes the cache key of each test target. | #7062, #7054 |

## The same concepts in other systems

| Concept                                            | Other systems                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Failures first, then the rest, in one run          | pytest `--ff`: "Run all tests, but run the last failures first" ([cacheprovider.py#L503-L511](https://github.com/pytest-dev/pytest/blob/f0b067d1921ab1fcb96aa484aa9ce0574e1fe8c0/src/_pytest/cacheprovider.py#L503-L511)). pytest `--nf` runs new files first.                                                                                                                                                                                                                                                                                                    |
| Only the failures, or all when none failed         | pytest `--lf` with `--lfnf=all` ([cacheprovider.py#L496-L502](https://github.com/pytest-dev/pytest/blob/f0b067d1921ab1fcb96aa484aa9ce0574e1fe8c0/src/_pytest/cacheprovider.py#L496-L502), [#L540-L553](https://github.com/pytest-dev/pytest/blob/f0b067d1921ab1fcb96aa484aa9ce0574e1fe8c0/src/_pytest/cacheprovider.py#L540-L553)). Jest `--onlyFailures` ([CLI.md#L319-L321](https://github.com/jestjs/jest/blob/aa88f7cf0bfc7a3a2efbfcab97914886b22d4454/docs/CLI.md#L319-L321)). Node `--test-rerun-failures`, which keys a test by its file, line and column. |
| Tests that changed code reaches                    | Jest `--onlyChanged`, from a static dependency graph ([CLI.md#L315-L317](https://github.com/jestjs/jest/blob/aa88f7cf0bfc7a3a2efbfcab97914886b22d4454/docs/CLI.md#L315-L317)). Vitest `--changed` and `--since-last-run`, which record the files each test loaded and compare modification times ([cli.md#L280-L296](https://github.com/vitest-dev/vitest/blob/fe3a7b275625b7eac1916274726d0a8f3ca98095/docs/guide/cli.md#L280-L296)).                                                                                                                            |
| A record of what each test read, kept between runs | Go `go test`: a cached result matches only runs "in which the files and environment variables are unchanged" that the test consulted (`go help test`, go1.24.0). `@useblacksmith/vitest` 0.7.2: a recorder in each Node process and worker of a test, with `fs` reads, child commands and package versions, compared by git blob hashes (its README, "How it works" and "Caveats").                                                                                                                                                                               |
| Failures that a selection would have missed        | `@useblacksmith/vitest` `shadow`: "runs every test but logs … which failing test files it would have skipped".                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| The runner apart from the test library             | Go: the `go test` command and the `testing` package. .NET: `Microsoft.Testing.Platform` and the MSTest, xUnit and NUnit frameworks. zukhruf: `@zukhruf/test-runner` and `@zukhruf/testing`.                                                                                                                                                                                                                                                                                                                                                                       |

Go, Vitest `--since-last-run` and `@useblacksmith/vitest` skip a test whose record says that nothing changed. This runner runs it in the second phase ([ADR 0002](./docs/adr/0002-the-runner-runs-the-affected-files-first-and-never-skips-a-file.md)).

## API

The package has one bin and no exports for code. The record is a file of the package, and its format can change in any release.

```text
test-runner [--record=<file>] [--selection=<glob>]... [<word for node --test>]... [<test file or glob>]...
```

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-the-test-runner-is-a-package-of-its-own-apart-from-nx.md): the test runner is a package of its own, apart from Nx.
- [ADR 0002](./docs/adr/0002-the-runner-runs-the-affected-files-first-and-never-skips-a-file.md): the runner runs the affected files first and never skips a file.
- [ADR 0003](./docs/adr/0003-a-test-file-is-affected-when-it-has-no-pass-or-something-it-read-changed.md): a test file is affected when it has no pass, or something it read changed.
- [ADR 0004](./docs/adr/0004-a-recorder-runs-in-every-node-process-of-a-test-file.md): a recorder runs in every Node process of a test file.
- [ADR 0005](./docs/adr/0005-the-caller-gives-the-path-of-the-record.md): the caller gives the path of the record.
- [ADR 0006](./docs/adr/0006-a-failure-in-the-second-phase-is-a-failure-with-no-code-change.md): a failure in the second phase is a failure with no code change.
