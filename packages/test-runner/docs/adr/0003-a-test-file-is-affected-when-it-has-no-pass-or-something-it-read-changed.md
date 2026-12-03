# A test file is affected when it has no pass, or something it read changed

Status: Proposed 2026-12-03 (backlog #7062).

Decision-makers: the zukhruf session c0ef1e38, from the probes and leaders below.

The first phase runs the affected files (ADR 0002). The rule that picks them can only change the order of a run, never its result: a file that the rule misses runs in the second phase. Thus a mistake of the rule costs time, not a wrong pass.

The leaders compare different things:

- Node `--test-rerun-failures` compares a test by its file, line and column. An edit in place or a moved line gives a wrong match (ADR 0002).
- Vitest `--since-last-run` compares modification times. Its docs warn that "a `git checkout` or an unpacked archive that sets old modification times is not detected" ([cli.md#L280-L296](https://github.com/vitest-dev/vitest/blob/fe3a7b275625b7eac1916274726d0a8f3ca98095/docs/guide/cli.md#L280-L296)).
- Jest `--onlyChanged` "requires a static dependency graph (ie. no dynamic requires)" ([CLI.md#L315-L317](https://github.com/jestjs/jest/blob/aa88f7cf0bfc7a3a2efbfcab97914886b22d4454/docs/CLI.md#L315-L317)).
- `@useblacksmith/vitest` compares git blob hashes of the files that each test loaded and read at run time, and installed packages by their version. Its `select()` (`dist/core/src/select.js`, 0.7.2) gives each test file a reason: `no record`, `changed: <file>` for a file in the closure of the file's dependencies and of the global files, or `failed last time`.

## Decision

A test file is affected when one of these is true. The first that is true is its reason:

1. **`run key changed`:** the record holds another run key (Node version, platform, CPU type, `DOCKER_HOST`, `DOCKER_CONTEXT`). Every file is affected.
2. **`global file changed: <path>`:** a file of the runner or the global setup has another blob hash. Every file is affected.
3. **`no record`:** the record has no finished run of the file.
4. **`failed last time`:** the last finished run of the file failed.
5. **`read changed code: <path>`:** the file itself, a module that it loaded, or a file that it read with `fs` has another blob hash now, or is gone.
6. **`changed package: <name>`:** a package under `node_modules` that it loaded has another version in its `package.json` now, or is gone.

The rules that write the record:

- **The blob hash of a file is the one of `git hash-object`.** In a git work tree, the runner reads the hashes of the clean files from the index (`git ls-files --stage`) and hashes only the changed ones. Outside git, it computes the same hash itself.
- **The recorder hashes a module from the source that Node loaded,** in its load hook (ADR 0004). An edit during the run cannot make the record wrong.
- **A run writes a pass only when it had no filter:** no `--test-name-pattern`, `--test-skip-pattern`, `--test-only` and no test files named in place of the selection. A pass of part of a file is not a pass of the file. A filtered run still writes a failure.
- **A file that did not finish keeps its old entry.** The rule compares the entry with the files of the next run, so an old entry cannot hide a change.
- **Each entry is written by an atomic rename,** one file at a time, so two runs that share a record lose no entry.

## Considered Options

- **Node's line keys.** An edit in place or a moved line gives a wrong match.
- **Modification times.** A checkout sets new times on unchanged files and can keep old times on changed ones.
- **A static import graph** (Jest `--onlyChanged`, madge). It misses a dynamic `import()`, a child process and a file read with `fs`.
- **Reasons for each test inside a file,** as `@useblacksmith/vitest` gives. The tests of a file run at the same time here, so a file takes about as long as its slowest test. It stays for later.

## Consequences

- A change to `packages/testing/src/…` affects only the `mutex` test files that loaded it, because the tests load other packages from their source (`--conditions=@zukhruf/source`). The Nx key, `^default`, changes for every file of the project.
- A package changed in place at the same version, a `patch-package` patch for example, affects no file. Its files run in the second phase.

## Confirmation

- The probe of 2026-12-03 (Node v26.13.1): a recorder in the load hook wrote the module and a short blob of its source for each process of a test file.
- `@useblacksmith/vitest` 0.7.2: `select()` in `dist/core/src/select.js`, `ls-files --stage` and `hash-object` in `dist/core/src/git.js`.
- The tests of the implementation will show each reason, and a filtered run that writes a failure but no pass.
