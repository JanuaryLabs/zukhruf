# Code copied across the repository: its workflows, actions and packages

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each place.

## In two places

**The check that a test run leaves git's tree as it was (shell, #9898).**

- Places: `.github/actions/run-planned-tests/run-planned-tests.sh` and the `darwin` job of `.github/workflows/check-and-test.yml`.
- Same: each compares `git status --porcelain --untracked-files=all` from before and after the run, also after a red run, and fails with the difference.
- Differs: the action makes the check around the tests of one machine of a plan; the job makes it around all its targets, as it runs a fixed list of projects and no plan.

**A release group that matches no project releases nothing (nx `RELEASE_GROUP_MATCHES_NO_PROJECTS`).**

- Places: `.github/actions/nx-release-version/version.mjs` and `packages/git-hooks/src/shipped-paths-worker.ts`.
- Same: each calls nx's `createNxReleaseConfig` and treats only the error code `RELEASE_GROUP_MATCHES_NO_PROJECTS` as "nothing to release"; every other config error still fails.
- Differs: the action prints that the commit has nothing to release and exits 0; the worker writes an empty result, so the commit-msg steps see no shipped path.
- Extract at a third place (#8483).
