# Code copied across the repository: its workflows, actions and packages

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each place.

## In two places

**The `expect` helper of a workflow test job (shell).**

- Places: the `affected-range` job and the `nx-release-version` job of `.github/workflows/actions.yml`.
- Same: `expect <name> <got> <want>` fails the step with a message when `<got>` is not `<want>`.
- Differs: the `nx-release-version` copy quotes the two values in its message, because they can be empty.

**A release group that matches no project releases nothing (nx `RELEASE_GROUP_MATCHES_NO_PROJECTS`).**

- Places: `.github/actions/nx-release-version/version.mjs` and `packages/git-hooks/src/shipped-paths-worker.ts`.
- Same: each calls nx's `createNxReleaseConfig` and treats only the error code `RELEASE_GROUP_MATCHES_NO_PROJECTS` as "nothing to release"; every other config error still fails.
- Differs: the action prints that the commit has nothing to release and exits 0; the worker writes an empty result, so the commit-msg steps see no shipped path.
- Extract at a third place (#8483).
