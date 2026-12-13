# zukhruf

## A commit is a release

The next push from any session sends every local commit to `main`, and the push releases it to npm. The release does not wait for CI: CI runs beside it and only reports ([root ADR 0007](docs/adr/0007-release-does-not-wait-for-ci.md)). The hooks prove most of a commit: the pre-commit hook runs `nx sync`, checks the format of the staged files, checks that `package-lock.json` records each staged `package.json` (`LockfileSync`), checks the README's Packages table and nx's `packageGroup` against the staged manifests, checks that `packages/nx/README.md`'s migrations table lists each migration of `packages/nx/migrations.json` (`MigrationsTable`), and runs `tools/peer-dependencies` (`PeerDependencies`: nx migrate and init keep each peer of a published package in its range) when the commit changes a file that check reads; the pre-push hook first merges `origin/main` when `main` lacks its commits (`MergeUpstream`: it merges as `git pull --no-rebase` does and stops the push once, so push again), then runs lint, typecheck and build on each pushed commit in a snapshot. No hook runs the tests, and nothing else runs them before npm gets the commit, so run this gate before the commit:

- `npx nx affected -t test --base=$(git describe --tags --abbrev=0 --match 'release/*')`. The tag is the last release, so the gate covers every commit that the next release publishes. Give no `--head`: with `--base` alone, Nx adds the uncommitted and untracked files to the commits since the tag, but with `--head=HEAD` it reads only the committed diff, so a gate before the commit would not test the change you are about to commit (nx 24.0.6, `command-line-utils.js` `parseFiles`; on 2026-11-22 it ran 0 tasks for an uncommitted `packages/nx/release.json`).

A commit that changes only Markdown files needs no gate. No test reads a document of this repository, so a change to a document cannot change the result of a test. The pre-commit hook checks the format, the README table, nx's `packageGroup` and nx's migrations table of the commit. When the commit adds or changes a test file or a test helper, or changes a copy ledger (`docs/copied-*.md`), run `npx nx run copy-check:check`: only CI runs that check, and a new test file can copy a helper of another file (686c8861 fixed a red main for six such copies). If a test starts to read a document, a change to that document needs the test gate again.

A project tagged `platform:darwin` runs its targets on a macOS runner in CI ([root ADR 0005](docs/adr/0005-a-project-that-needs-macos-runs-its-targets-on-a-macos-runner.md)). On a Mac, its tests run in the gate like the others. On Linux, such as the devbox, add `--exclude='tag:platform:darwin'` to the gate, as CI's Linux job does (ADR 0005: they fail off macOS with `LaunchdUnavailableError`).

## Docs

Write the docs of a package as [docs/writing-package-docs.md](docs/writing-package-docs.md) says.
