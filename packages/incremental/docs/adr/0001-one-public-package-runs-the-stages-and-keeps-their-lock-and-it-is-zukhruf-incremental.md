# One public package runs the stages and keeps their lock, and it is @zukhruf/incremental

Status: Accepted 2026-12-10 (backlog #7756).

Decision-makers: Ezz, on three splits that the evidence did not decide: one package for the stages and their lock, not a lock alone (2026-12-10); the name `@zukhruf/incremental` ("pipeline" is generic, 2026-12-10); and public on npm (2026-12-10). The zukhruf session of #7756 decided the layer from root ADR 0001.

retrieval-eval runs systems, asks a paid model for judgments and scores the runs. Each step reads files that an earlier step wrote. It must not run a paid or slow step again when nothing it used changed, and it must not skip a step whose code, settings or files changed. retrieval-eval ADR 0002 first planned a lock file as a piece of its own. No leading tool ships the lock alone: DVC's `dvc.lock`, go-task's `.task/` and doit's `.doit.db` each belong to the runner that orders and runs the steps.

No own package does it. `@zukhruf/fs` gives the building blocks (`atomicWrite`, `FileLock`). `@zukhruf/checkpoint` keeps a stream's position, `@zukhruf/snapshot-differential` diffs records, `@zukhruf/embedding-cache` remembers model calls, and `@zukhruf/single-flight` joins calls: other concepts. A search of zukhruf, elt, deepagents, sdk-it and retrieval-eval for `topolog`, `toposort`, `kahn` and `up.to.date` found no copy (2026-12-10). Node gives `fs.glob`, `path.matchesGlob`, sha256 and `module.findPackageJSON`, but no runner, no graph and no lock. No npm package runs in-process functions ordered by their files with a content lock and a manual stage (README, "Why not an npm package").

## Decision

- One package holds the stages, their order, the plan, the graph and the lock.
- It is `@zukhruf/incremental`, public on npm. The name says its defining property: a stage runs again only when what it used changed. Make, Gradle and DVC call this an incremental build.
- It is strike 1 by request: no copy exists. Domain-free stdlib meant for npm moves at strike one (diagram ADR 0001).
- It is in the base layer (`std:base`, root ADR 0001): it imports Node, `@zukhruf/fs`, `@zukhruf/snapshot-differential` and npm packages.

## Considered Options

- **A lock on its own, as retrieval-eval ADR 0002 planned.** Ezz reversed it: no leader ships the lock without the runner.
- **`@zukhruf/pipeline`**, DVC's word. Too generic, and beside Node's `stream.pipeline` and `@zukhruf/pipes`.
- **`@zukhruf/make`.** It says "build tool" to a reader, and the stages are not builds.
- **`@zukhruf/tasks`, `@zukhruf/up-to-date`.** "Task" means a promise or a test in JavaScript; "up-to-date" names the lock-only scope.
- **A home in retrieval-eval, `@zukhruf/fs` or `@zukhruf/evals`.** The concept has no retrieval word; `fs` holds one concept (root ADR 0001, rule 1); `evals` is of one domain.

## Consequences

- retrieval-eval ADR 0002 needs a status paragraph that names this package.
- retrieval-eval moves its runner onto the package after the first release (#7756).

## Confirmation

- DVC 3.67.1 keeps `dvc.lock` beside `dvc.yaml` and writes it from `dvc repro`, its runner.
- go-task: "method: checksum … compares the content of source files with a saved fingerprint" (`website/src/latest/docs/guide/up-to-date.md` lines 14-82), stored in `.task/` by the runner.
- Probe of Node 26.14: `import.meta.resolve('./x.js', 'file:///a/b/c.js')` gives `file:///tmp/x.js`, so Node cannot resolve another module's imports in-process.
