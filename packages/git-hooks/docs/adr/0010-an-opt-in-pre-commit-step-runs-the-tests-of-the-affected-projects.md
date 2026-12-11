# An opt-in pre-commit step runs the tests of the affected projects

Status: Accepted 2026-12-11 (backlog #7904).

Decision-makers: the owner, 2026-12-11 (retrieval-eval #7866 finding 12): a pre-commit test gate for retrieval-eval, built from this package ("yes. read all hooks from zukurf first from git hook"). The shape of the step: the implementer session of #7904, from `Build` and `Codegen` of this package.

retrieval-eval has no CI, by the owner's ruling, and no remote. So no check keeps a commit with a failing test out of its history. The repos with no CI that had a test gate ran it in pre-push: agent-backlog and agent-plugin run `Build({ targets: ['build', 'test'] })` there (#7232, closed 2026-12-04), and sdk-it runs a hand-written `AffectedTestBuild`. Git runs pre-push only on `git push`, and a repo with no remote never pushes, so that gate never runs in retrieval-eval.

The package had no pre-commit step that runs tests. `Codegen` runs named nx targets in a snapshot of the staged commit, but it is made to stage generated files, and it runs a fixed list of targets, not those of the affected projects. The README example `AffectedTest` is a pre-push step.

## Decision

`AffectedTests` is a `Step<Commit>`, named `test`. It runs `nx affected --targets=<targets> --files=<staged paths>` in the snapshot of the staged commit, with packages. The default target is `test`. The staged paths are the diff entries of `commit.changes()`, deleted paths too, the same input as the `when` of `Codegen`. nx adds each project that depends on an affected project.

- A failed task stops the commit. The outcome names each failed task as `<project>:<target>`, and shows the lines that explain it, as `Build` does.
- A run that has no task skips, and the commit goes on: `skipped: no affected project has the target test`. A commit that changes no file skips before nx runs: without `--files`, nx affected reads the diff from a base branch.
- The step is opt-in. No hook of this package adds it. zukhruf itself runs no tests in its hooks: its AGENTS.md runs `nx affected -t test` by hand before a commit, and CI runs the tests (`.husky/pre-push.ts`: tests stay in CI). A repo with CI does not make each commit wait for its tests.

`Build` and `AffectedTests` share one module, `src/nx-tasks.ts`: run nx in a snapshot, read the summary of the run that nx writes to `run.json` in its cache folder (`StoreRunInformationLifeCycle` of nx 24.1.1, `dist/src/tasks-runner/life-cycles/store-run-information-life-cycle.js`), and give the failed tasks and their lines. The code moved from `build.ts`; it is not a copy.

nx writes `run.json` to one path in each cache. In the pre-push hook, `build.lock` lets one build run at a time. The pre-commit hook had no such lock, because its steps only read. Two commits in one repo can run `AffectedTests` at the same time, and one would read the summary of the other and name the wrong task. So the shared module holds a file lock beside the cache, `<cache>.lock`, from the removal of the old `run.json` to the read of the new one. In the pre-push hook, `build.lock` is held already, so that lock never waits.

## Considered Options

- **`Build` with a `test` target in pre-push.** Git never runs pre-push in a repo with no remote.
- **`Codegen` with `run: ['<project>:test']` and `stage: []`.** It runs a hand-kept list of targets, not the affected ones, and it uses a codegen step for a gate.
- **`nx run-many` over the projects of `nx show projects --affected`.** nx computes the project graph two times. `nx affected` does it in one run.
- **`nx affected --base=HEAD~1 --head=HEAD` in the snapshot.** The first commit of a repo has no parent. `--files` reads the same diff, and matches the `when` of `Codegen`.
- **Read the failed tasks from the terminal output of nx.** That text has no stable format. `run.json` has typed fields, and `Build` reads it already.
- **No lock.** Two commits at the same time read each other's summary.
- **On by default, or in zukhruf's own hook.** Each commit of each session would wait for the tests, and zukhruf runs them in CI.

## Consequences

- A repo turns the gate on with `new AffectedTests()` in `.husky/pre-commit.ts`. A commit waits for the tests of the affected projects. A second run of the same tree gets its tasks from the nx cache of the state folder.
- A second commit in the same repo waits for the tests of the first. The wait prints no notice: a step has no line for a notice, and the notice of the snapshots belongs to `Snapshots`, which does not run nx.
- The state folder gets `nx.lock` and `nx-pre-commit.lock`.
- The staged paths go to nx in one argument, as in `Codegen`. A commit with very many paths can reach the limit of the length of a command line.

## Confirmation

`src/affected-tests.test.ts` runs the real pre-commit hook in a git repo with an Nx workspace of npm (nx 24.1.1 of zukhruf's install), where project b depends on a, and c depends on nothing:

- A staged change in a that breaks the test of b stops the commit with `test  1 of 1 tasks failed: @probe/b:test` and the failing test, also when the working tree holds a fix that is not staged.
- A staged change in a passes while the test of c, which no staged change affects, fails in the base commit.
- A staged README outside each project skips with `skipped: no affected project has the target test`, also while the test of c fails.
- An empty commit skips with `skipped: the commit changes no file`.

`src/build.test.ts` passes without a change after the move of the shared code to `src/nx-tasks.ts`.
