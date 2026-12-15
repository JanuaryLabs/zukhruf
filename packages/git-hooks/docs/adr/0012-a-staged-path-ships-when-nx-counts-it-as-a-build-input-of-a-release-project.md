# A staged path ships when nx counts it as a build input of a project in the release group

Status: Accepted 2026-12-15 (backlog #8368, #5842, #6065).

Decision-makers: the owner, 2026-12-15 (session 77cedb94, recorded on #8368), for the definition: "A staged path is shipped when nx counts it as an input of the build target of a project in the release group". The implementer session of step 2 of that plan, from the measurements below, for where nx runs and how nx judges a deleted path.

Three commit-msg checks ask one question: which staged files ship in a published package. #5842 stops a commit whose type releases nothing, such as `test`, when it stages shipped files, because npm then never gets the change. #6065 stops a `fix` commit that changes shipped source and stages no test. #8368 stops a change of the public API of a published package that names no consumer item. Since [ADR 0011](./0011-a-commit-msg-step-reads-the-message-and-the-staged-commit.md), a commit-msg step reads the message and the `StagedCommit`, so each check can read both. This record decides the one answer that the three checks share.

nx release puts a project in a release group by `release.projects` or `release.groups` of `nx.json`, and of each file that `nx.json` extends. zukhruf keeps its config in `packages/nx/release.json`, with `"projects": ["tag:npm:public"]`, and its `nx.json` extends that file. nx tags each package that npm may publish, one without `"private": true`, with `npm:public`. nx release counts each file under the root of a project as a change of the project. That count is too wide for the checks: a test file, the README and `src/testing/**` change no file of the tarball. The inputs of the build target leave them out. `npx nx show target inputs git-hooks:build --check …` (nx 24.1.1) marks `src/step.ts` and `package.json` as inputs, and `src/step.test.ts`, `README.md` and `src/testing/probe-tarball.ts` as not.

## Decision

A changed path of the staged commit ships when nx counts it as an input of the `build` target of the project that owns it, and that project is in a release group of the repo's nx release config. The internal module `src/shipped-paths.ts` gives them: `shippedPaths(commit: StagedCommit): Promise<readonly ShippedPaths[]>`, where `ShippedPaths` is `{ project, paths }`, sorted by project and by path. The paths are relative to the top of the repo. The module is not exported from `src/index.ts`. The checks of #5842, #6065 and #8368 read it.

1. **nx decides each part.** A worker, `src/shipped-paths-worker.ts`, loads the nx of the snapshot and asks it:
   - the release groups: `createNxReleaseConfig` with the `release` of `readNxJson()`, which follows `extends`, as `nx release version` reads them (`nx/src/command-line/release/version.js:44-48`);
   - the build inputs that each changed path matches: `computeAffectedTasks` for the target `build`, with `explain: true`, as `nx affected -t build --explain` selects tasks (`nx/src/command-line/affected/affected.js:48-73`). A path ships when the reason of a build task is `input-file` with that path;
   - the owner of a path: `findProjectForPath`. A build also reads the files of other projects, such as the outputs of a dependency. A path ships in the project that owns it, not in each project whose build reads it.
2. **A deleted path counts.** The task selection of nx matches the changed paths against the patterns of the inputs, not against the files on disk. Thus a deleted path matches the inputs that read it while it was there. Deleting a shipped file changes the package.
3. **nx runs in the snapshot of the staged commit, with its packages**, as [ADR 0004](./0004-a-step-reads-a-tree-and-runs-its-tools-in-a-snapshot.md) gives for each tool: `commit.snapshot({ packages: true })`, then `snapshot.run(process.execPath, [worker, request, result])`. The worker runs with the tool environment and the snapshot as its current folder, so nx finds the workspace of the commit, and `require` resolves the nx of the commit's packages. The changed paths go to the worker in a file, and its answer comes back in a file, so a large commit does not reach the limit of the command line, and the output of nx is not parsed.
4. **A commit that changes no file opens no snapshot.** It ships nothing.
5. **A failure of nx is an error.** When the worker exits with a code other than 0, such as when nx release rejects its config, `shippedPaths` throws an error with the output of the worker. The step that reads it decides its outcome.

## Considered Options

- **The files under the root of each release project, as nx release counts them.** A test, the README and `src/testing/**` then ship, so a `test` commit and a `fix` commit with only a test would be refused.
- **A glob list in the package, such as `src/**/*.ts` without `*.test.ts`.** It restates what nx infers from `tsconfig.lib.json`, `package.json` and the `namedInputs`, and it differs in each repo.
- **`HashPlanInspector.inspectTaskInputs` of nx, one graph for each release project.** It lists the files that the task hashes, from the files on disk. A deleted file is not on disk, so it is never an input, and a commit that deletes a shipped file would ship nothing. The task selection of nx gives the same answer for the files that exist (each `input-file` reason of the probe below is a file of `inspectTaskInputs`), and it also judges a deleted path.
- **`nx show target inputs <project>:build --check <paths>` for each project.** It is one nx process for each release project that the commit touches, at about 6 s each from the CLI, and its answer is text for a person.
- **nx in the working tree, from the hook process or with the packages of the working tree.** It is about 0.3 s faster (below), but it judges the files of the working tree, with edits that are not staged, which [ADR 0001](./0001-a-hook-reads-the-staged-commit-and-stages-only-what-its-steps-wrote.md) forbids, and it runs a tool with packages other than those of the commit, which ADR 0004 point 7 forbids. A snapshot without packages cannot run nx: nx and its plugins are in `node_modules`.
- **A worker in the snapshot, with its packages, that asks nx's task selection.** This option was selected.

## Consequences

- A check that reads `shippedPaths` pays for the snapshot of the staged commit with packages, and for one nx process. In a commit-msg run, the checks share one snapshot, and each call runs the worker again.
- A commit that changes a lockfile waits for the install of that lockfile, as each step with packages does (ADR 0004).
- A release project without a `build` target has no build inputs, so it ships no path.
- A repo whose nx release config nx rejects, such as one whose release group matches no project, gets the error of nx from each check that reads `shippedPaths`.
- The worker loads modules under `nx/src/*`, which the `exports` of nx name, as `NxReleaseScope` does ([ADR 0003](./0003-a-commit-msg-step-asks-the-parser-of-the-repos-own-nx.md)). `computeAffectedTasks` with `explain` is in nx 24.1; with an nx that does not have it, the worker fails and the check stops with the error of nx. When nx moves these modules, the worker must follow it.

## Confirmation

- Measured on zukhruf on 2026-12-15 (Linux, Node 26.14.0, nx 24.1.1, the packages of the working tree linked as the staged lockfile matches them, three runs each), with seven paths (`src/step.ts`, `src/step.test.ts`, `README.md`, `package.json`, `src/testing/probe-tarball.ts` and a deleted `src/deleted-gone.ts` of git-hooks, and `packages/fs/src/index.ts`):
  - in the snapshot with packages: 1.17 to 1.21 s, of which 0.39 s opens the snapshot and 0.77 to 0.81 s runs the worker;
  - in the working tree: 0.85 to 0.93 s for the worker.
  - Both gave `fs`: `packages/fs/src/index.ts`, and `git-hooks`: `package.json`, `src/deleted-gone.ts` and `src/step.ts`. The CLI probe of the definition took about 6 s for one project.
- `src/shipped-paths.test.ts` runs `shippedPaths` in a commit-msg step on a temporary nx workspace whose `nx.json` extends the file with the release config: a staged source file of a release project ships under its project; its test file, README and `src/testing` file do not; a source file of a private project, outside the release group, does not; a deleted source file of a release project ships. Each test caught its mutation (the write-test `mutate.mjs`): `shippedPaths` that returns nothing; each changed path taken as a build input; the release group check removed; the release config read without `extends` (nx then rejects the config); the deleted paths left out.
