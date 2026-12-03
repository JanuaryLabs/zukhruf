# The caller gives the path of the record

Status: Proposed 2026-12-03 (backlog #7062).

Decision-makers: the zukhruf session c0ef1e38, from root ADR 0004 and the leaders below.

A record must live somewhere between runs. zukhruf packages take paths, the clock and the environment as inputs with no default (root ADR 0004, and the rules of each package since). The leaders keep it in a folder of their own: pytest in `.pytest_cache` (the `cache_dir` ini option), Jest in its `cacheDirectory`, Go in `GOCACHE`, `@useblacksmith/vitest` in the `cacheDir` of Vite and, on a Blacksmith runner, in the Actions cache.

## Decision

The caller gives the path of the record with `--record=<file>`. The runner has no default path.

- Without `--record`, the run keeps no record: every file is affected, and the run has one phase, as before this package.
- The record holds a format version. A record of another version, or one that the runner cannot read, counts as no record, with a warning.
- `@zukhruf/nx` gives each project its own record: `{workspaceRoot}/node_modules/.cache/@zukhruf/test-runner/<project>.json`. `node_modules` is ignored by git, so the record never goes into a commit.

## Considered Options

- **A default path,** for example in `node_modules/.cache`. It goes against root ADR 0004, and two projects in one folder would share it without knowing.
- **One record for the workspace.** Two projects can have a test file at the same relative path (`src/index.test.ts`).

## Consequences

- A CI run with a fresh checkout has no record, so every file is affected, and the run is the same as before.
- Two sessions in one checkout share the record of a project. The runner writes each entry by an atomic rename (ADR 0003), so at worst one session changes the order of the other's next run, never its result.

## Confirmation

- pytest `cache_dir` ([cacheprovider.py#L539](https://github.com/pytest-dev/pytest/blob/f0b067d1921ab1fcb96aa484aa9ce0574e1fe8c0/src/_pytest/cacheprovider.py#L539)); `@useblacksmith/vitest` 0.7.2, `recordsPath(this.vitest.vite.config.cacheDir)` in `dist/vitest/src/records.js`.
- The tests of the implementation will show a run without `--record` that runs every file in one phase, and a record of another version that counts as no record.
