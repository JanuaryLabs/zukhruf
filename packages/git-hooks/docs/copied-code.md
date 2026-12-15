# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## In two places

**The remote-tracking ref of HEAD's branch on the remote of the push (the upstream of ADR 0008).**

- Places: `mergeUpstream` in `src/branch-commit.ts` (the source, ADR 0008) and `Push.distanceFromUpstream` in `src/push.ts` (the copy, #8381).
- Same: `refs/remotes/<remote>/<branch>`, the branch of the same name on the remote that the hook gets as its first argument, with `refs/heads/` cut from the branch's ref.
- Differs: the source fetches into the ref and merges it; the copy reads it without a fetch, to count the commits that each side lacks.
- A fix in one copy goes into the other, and the commit names both files; a third place extracts it.

**Is the upstream a rewrite of what this checkout holds.**

- Places: `mergeUpstream`, `droppedCommits` and `rewrittenTwins` in `src/branch-commit.ts` (the source), and agent-plugin `coding/upstream-notice/notice.ts` (the copy; agent-plugin `docs/copied-code.md` C15).
- Same: no merge base is a rewrite; a commit that an earlier value of the remote-tracking ref held (its reflog), that HEAD holds and the upstream no longer does, is a rewrite, checked before the behind count; without a reflog, patch twins with equal author date, committer date and message are rewritten twins.
- Differs: this package refuses the push and also reads the tracking ref from before its own fetch; the copy only tells a Claude Code session at its start.
- A fix in one copy goes into the other, and the commit names both files; a third place extracts it (agent-plugin #7705).

**The PATH of a hermetic test environment (test helper).**

- Places: `toolFolders` and `isolatedEnvironment` in `src/testing/hooked-repository.ts`, and `toolFolders` and the `PATH` of `workspace` in `packages/nx/src/testing/workspace.ts` (the source, zukhruf 0668519a, #6131).
- Same: the folder of each named program, found with `command -v`, after the folder of node and before /usr/bin and /bin, so NixOS finds programs that are not in /usr/bin.
- Differs: the programs. This copy names git, npm and tar, which the hook and its tests start; nx names basename, mkdir and rm, which its fixtures' scripts run.
- Until a third place needs it, a fix in one copy goes into the other, and the commit names both files.

**A patched probe dependency from a registry (test helper).**

- Places: the arrange step of "the install has each file of the commit that npm reads: the patch file of patchedDependencies and .npm-extension.cjs" in `src/snapshot-packages.test.ts` (the source, #7740), and of "a merge that brings a changed lockfile with patchedDependencies installs the dependency patched in the working tree" in `src/merge-upstream.test.ts` (the copy, #7743).
- Same: `probe-dep` 1.0.0 with `exports.v = 'original'`, packed with `npm pack --offline` into the npm cache that the `.npmrc` names, so the lockfile resolves it from the default registry and npm applies its patch (npm patches only a dependency from a registry) without a fetch.
- Differs: the source installs it in the commit's snapshot; the copy installs it in the peer clone, then in the working tree after the merge.
- Until a third place needs it, a fix in one copy goes into the other, and the commit names both files.

**The packages of a probe workspace (test helper).**

- Places: `src/build.test.ts` and `src/push.test.ts`.
- Same: each package gets a link in `node_modules/@probe`, and the repo gets a link to the `nx` of this workspace.

**The start of a probe workspace on the install of this repo (test helper).**

- Places: `src/codegen.test.ts` and `src/sync.test.ts`.
- Same: `node_modules` is a link to the install of this workspace, and the repo gets the `.gitignore` and the `package.json` of an npm workspace.

**`isDockerfile`.**

- Places: `src/no-numeric-pins.ts` and `src/dockerfile-installs.ts`.
- Same: a file whose name is `Dockerfile`, or holds it as a part between dots, in any case, such as `Dockerfile.migration`, `api.Dockerfile` or `dockerfile.api`.

**The lint of staged files with the commit's ESLint.**

- Places: `src/dependency-checks.ts` and `src/workflow-checks.ts`.
- Same: `LintResult` and `isLintResults`, the run of `eslint --format json --no-warn-ignored` in the snapshot, the failure on exit code 2, and the report of each error as `<path>:<line>  <message>  <rule>` with the `npx eslint` command to run.
- Different: `DependencyChecks` lints the `package.json` of each touched project, a deletion included; `WorkflowChecks` lints each staged file under `.github` and skips a deletion.

**A workflow file of `.github`.**

- Places: `src/no-numeric-pins.ts` (`isWorkflow`) and `src/workflow-checks.ts` (`WORKFLOWS`).
- Same: a `.yml` or `.yaml` file under `.github/`.

**A fake npm registry that sends npm itself to npmjs (test helper).**

- Places: the registry of `src/newest-release.test.ts` (the source) and the registry of the test "a merge that brings a lockfile whose tarball npm cannot fetch …" in `src/merge-upstream.test.ts` (the copy, 3b718cc7, #8092).
- Same: a request for `/npm` or `/npm/-/…` gets a 302 to `https://registry.npmjs.org`, so the hook's `npx npm@latest` loads while every other package comes from the fake registry.
- Differs: the source serves released tarballs and answers 404 for the rest; the copy answers 404 for every tarball.
- A fix in one copy goes into the other, and the commit names both files; a third place extracts it (#8099).

## Test helpers of one name, in two places

Found by copy-check's near-copy check (#6122).

**`shown`, which reads the JSON line that a hook prints and asserts its shape.**

- Places: `src/push.test.ts` and `src/tree.test.ts`.
- Same: it finds the line with a regular expression, parses its JSON and asserts it with a type guard.
- Differs: the line's label (`updates` or `tree`) and the guard.

**`workspace`, which makes a repository with the hook and the folders a check reads.**

- Places: `src/dependency-checks.test.ts` and `src/workflow-checks.test.ts`.
- Same: a repository with the steps of one check only, and its folders.
- Differs: the check (`dependencyChecksOnly` or `workflowChecksOnly`) and the folders (`packages/a/src` and `packages/b/src`, or `.github/workflows` and `src`).

**`workspace`, which makes an npm nx workspace that a commit-msg step reads shipped paths in.**

- Places: `src/release-type.test.ts` and `src/fix-test.test.ts`.
- Same: an npm workspace with nx and its tool packages installed, an nx release config, and a published package that builds.
- Differs: fix-test's workspace has two published packages with a `test` target and stages a change by appending a line; release-type's has one package and takes the release config as a parameter.
- The consumers step of #8368 (plan step 6) adds a third commit-msg test workspace: extract it there (#8495).
