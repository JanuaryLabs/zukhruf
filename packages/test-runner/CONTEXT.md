# Test runner

The test runner starts the `node:test` files of a project, decides which files start first, and keeps a record of each file between runs.

## Language

### A run

**Test runner**:
The program that runs the tests and reports the results. The term is the Test Runner pattern of Gerard Meszaros, _xUnit Test Patterns_ (2007), and the title of the `node:test` docs ("Test runner").
_Avoid_: Test command, test harness (Node's own word for its internal root test)

**Test file**:
A file of tests that runs in its own Node process, as `node --test` runs it. The test file is the unit that the runner orders.
_Avoid_: Spec, suite (a suite is a group of tests inside a file)

**Selection**:
The globs of test files that a run expands, or the test files that a run names.
_Avoid_: Test pattern

**Test run**:
One call of `test-runner`. With a record, a test run has a first phase and a second phase.
_Avoid_: Session, attempt (Node's word for one entry of its rerun state)

**First phase**:
The part of a test run that runs the affected files. When one of them fails, the test run stops. The word is our own.
_Avoid_: Fast lane, pre-run

**Second phase**:
The part of a test run that runs the test files that are not affected. It starts only when the first phase passes. The word is our own.
_Avoid_: Rest run, full run (the second phase runs only the other files)

### The record

**Record**:
A file that holds, for each test file, the result of its last finished run and what it read in that run. The caller gives its path. Vitest and `@useblacksmith/vitest` use the same word for the same data.
_Avoid_: Cache (a cache gives a result without a run, and the runner never does), state file (Node's word for its `--test-rerun-failures` file)

**Recorder**:
The module that the runner preloads into each Node process of a test file. It writes each module that the process loads and each file that it reads with `fs`.
_Avoid_: Tracer, spy

**Blob hash**:
The hash that git gives the content of a file, as `git hash-object` prints it. The runner compares a file by its blob hash, and it computes the same hash itself outside a git work tree.
_Avoid_: Checksum, mtime (a modification time changes on checkout and stays on some edits)

**Global file**:
A file that every test file depends on: a file of the runner, or the global setup. A change to a global file affects every test file.
_Avoid_: Shared file

**Run key**:
The Node version, the platform, the CPU type, `DOCKER_HOST` and `DOCKER_CONTEXT` of a test run. A record holds the run key of the run that wrote it. These are the inputs of the `@zukhruf/nx` test cache beside the files (its ADR 0023).
_Avoid_: Environment hash

### The decision

**Affected file**:
A test file that has no record, failed last time, or read something that changed since its last run. The term is the one of Vitest ("Running Only Affected Tests") and `@useblacksmith/vitest` ("the affected selection").
_Avoid_: Suspect, impacted file, dirty file

**Reason**:
Why a test file is affected: `no record`, `failed last time`, `read changed code`, `changed package`, `global file changed` or `run key changed`.
_Avoid_: Cause

**Failure with no code change**:
A failure of a test file in the second phase. The file passed in its last run and nothing it read changed, so the code is not the cause. The term is our own; a flaky test and an undeclared input are the two causes it names.
_Avoid_: Flake (one of the two causes, not the failure)
