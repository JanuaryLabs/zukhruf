# The test target is cached, keyed by the Node version, the platform, the CPU type and the Docker engine

Tests changed on 2026-12-30 (#11966): of the four tests that the Confirmation names, only "a project that owns test files gets the test target …, cached and keyed by …" stays. "a repeat run with a seed of its own runs the tests again, and a run with the same seed replays them" still shows a replay.

Status: Accepted 2026-11-30 (backlog #6677).

Amended on 2026-12-15 (#6687, Ezz chose weekly): the bound for a floating image tag that moves while the project's files stay is a full CI run each Monday at 04:43 UTC, with every project and no cached result ([root ADR 0015](../../../../docs/adr/0015-a-ci-run-started-by-hand-tests-every-project-with-no-cached-result.md)). A moved tag is tested within a week. The SQL Server image no longer floats: it is pinned by digest (testing ADR 0051).

Changed in part on 2026-12-03 (#7054): in a workspace that holds the runner as its own source, as zukhruf holds this package, the key also holds the files of the runner: `run`, `concurrent-tests`, `concurrent-node-test` and `test-file`, as `{workspaceRoot}/…` file inputs. No project of a test depends on them, so before this an edit of the runner, such as 54d56c96 or 4a7a22db, replayed the cached results of every other test target. In `node_modules` the lockfile keys them already, and Nx hashes no file outside the workspace, so the plugin adds them only inside the workspace.

Changed in part on 2026-12-03: the runner loads the workspace packages that its package needs at run time by their source, `@zukhruf/process` and through it `@zukhruf/async`, and the projects of 11 test targets depend on neither, so an edit of `packages/process/src/command.ts` replayed their cached results. The key now also holds each workspace package reached through the `dependencies` of the runner's `package.json`, transitively, as a `{workspaceRoot}/<package>/**/*` input with a negative input that leaves out its test files. A dependency that resolves into `node_modules` is keyed by the lockfile already and is left out.

Changed in part on 2026-12-04 (#7104): in a workspace that defines the named input `production`, in `nx.json` or in the project, the file part of the key is `default` less the project's own `README.md`, `CONTEXT.md`, `CHANGELOG.md` and `docs/**`, plus `^production`, the pattern of `@nx/vitest` and `@nx/jest` (`'production' in namedInputs ? ['default', '^production'] : ['default', '^default']`). `init` and the `exclude-documentation-from-production` migration leave the same four paths out of `production`, which already leaves out the tests. Before this, an edit of a README, of the docs of a dependency or of a dependency's test file ran the tests of the project and of every dependent again. Read traces of the tests of every repo that uses this package found no test that reads those files. Only the files of the project root and its `docs` folder go out: a `README.md` deeper in a project can be a test's fixture, as in mteb. A workspace without `production` keeps `["default", "^default"]`, because `^production` stops Nx with "Input 'production' is not defined" when no project defines it.

Status, 2026-12-01 (#6775): the decision holds. The Confirmation's proof setup changed: since ad06096a, `src/testing/workspace.ts` gives nx the test run's `NODE_OPTIONS` in every run, not two variables of the mutant only in a proof run, because the write-test prover now carries its mutant in `NODE_OPTIONS` alone (agent-plugin 138ef89).

Status, 2026-12-24 (#9848): the decision holds, and `NODE_OPTIONS` joins the key: it reaches every Node process of a run, and write-test's `mutate.mjs` carries each mutant there, so a mutation run gets its own key and never replays the green run. A repeat of a run, as for a flaky test, gives each run its own seed (`nx run <project>:test -- --test-random-seed=<n>`): Nx hashes the arguments, so each seed runs once. The Consequence "A run that must prove a change uses `--skip-nx-cache`" no longer holds: neither needs the flag.

Decision-makers: the owner, who chose "in the plugin, for every repo" (2026-11-30), and who chose in 03ae010f to cache the tests that use Docker too; the zukhruf session d5422351, which measured the cost and probed the key.

Nx replays a cached task when its key, the hash of its inputs, did not change. Before this decision, the plugin gave the test target `cache: false`. [ADR 0004](./0004-node-test-target-from-test-files.md) rejected a cached test target because "No repo caches a `node:test` run today". [ADR 0005](./0005-docker-tests-get-the-global-setup.md) accepted `cache: false` because "The result depends on the engine, not only on the files". A repo that wanted a cache set it in `targetDefaults.test`.

These facts changed:

- zukhruf caches its tests since 03ae010f (#4831), with `{ "runtime": "node --version" }` in the inputs. It keys them on the Docker engine since 03315e21 (#5974), with `{ "env": "DOCKER_CONTEXT" }` and `{ "env": "DOCKER_HOST" }`.
- deepagents and elt use `@zukhruf/nx/test` and set no `cache` in `targetDefaults.test`. So their tests never replay.
- In three green zukhruf CI runs (2026-11-29, `NX_PROFILE`), 94% of the task time that ran was `test`. A remote cache (#6676) for a repo whose tests never replay saves only the other 6%.
- Nx puts neither the platform nor the CPU type in a key. A probe on 2026-11-29 (#6677) ran a cached task that writes `process.platform` on macOS arm64. A Linux x86_64 container with the same files computed the same hash (3933582163506365964), read the result from a shared cache, and its output file said `darwin v26.13.1`. With a runtime input that prints the platform, the two hashes were different (11784802941211054341, 17511312585007569492).
- A test can pass on one platform and fail on another. CI's Linux run is the only Linux test of a release, because a release does not wait for CI (root [ADR 0007](../../../../docs/adr/0007-release-does-not-wait-for-ci.md)).

## Decision

The plugin gives the test target `cache: true` and these inputs, in `src/test/plugin.ts`:

```json
[
  "default",
  "^default",
  { "runtime": "node -p process.version+process.platform+process.arch" },
  { "env": "DOCKER_CONTEXT" },
  { "env": "DOCKER_HOST" }
]
```

1. **One runtime input prints the Node version, the platform and the CPU type.** One command costs one process for each hash. The command has no space and no quote in its expression, so `sh` and `cmd` give it the same argument: `cmd` keeps quotes, and `sh` removes them.
2. **Each test target keys on the Docker engine**, also a project without the tag `test:docker`. A project that uses Docker but has no tag stays keyed.
3. **A project with the tag `test:docker` is cached too**, as the owner chose in 03ae010f.
4. **zukhruf's `nx.json` drops `cache` and `inputs` from `targetDefaults.test`**, and keeps its `dependsOn: ["...", "build"]`.
5. **A repo can still turn the cache off.** `targetDefaults` and `project.json` come after the plugin, so `"cache": false` there wins.

The key relies on the ignore line `test-results.xml` that `init` writes in `.gitignore` (`src/generators/init/files.ts`). Nx hashes no ignored file. Without that line, the report that a run writes is in the key of the next run, and no run replays.

## Considered Options

- **Keep `cache: false`, and each repo opts in (ADR 0004 and 0005).** Two of the three repos that use the plugin never opted in. The rule of which inputs make a result reusable lived in the `nx.json` of one repo.
- **Cache only the projects without `test:docker`.** The tests that use Docker are the slowest (in one CI run: `mutex:test` 591 s, `testing:test` 448 s), and the owner chose to cache them.
- **Keep zukhruf's old key, without the platform and the CPU type.** A shared cache then serves a macOS pass to a Linux run (the probe above).
- **Two runtime inputs, `node --version` and one for the platform and the CPU type.** Two processes for each hash, for one set of facts.

## Consequences

- A repo that moves to this version replays each test whose inputs did not change. The first run after the move is cold, because the key changed.
- Each test run now adds an entry to the local cache of the repo (`~/.nx/<id>`), and no repo caps that cache yet: on 2026-11-30 the caches held 16 GB and the disk filled (#6692).
- With a shared cache (#6676), a result serves only a run on the same Node version, platform, CPU type and Docker engine.
- These are not in the key, so a cached pass can stand for a run that would fail:
  - an engine that `docker context use` selects, which changes no variable (03315e21);
  - a floating image tag that moves while the project's files stay: `mysql:lts`, `mariadb:lts`, `postgres:18-alpine`, `mcr.microsoft.com/mssql/server:2022-latest`. A bound for this is open (#6687);
  - a test that reads the network, another variable or the clock.
- A run that must prove a change uses `--skip-nx-cache`.

## Confirmation

- Tests in `src/test/plugin.test.ts`: "the key of the test target names the Node version, the platform and the CPU type…", "a project that owns test files gets the test target … cached and keyed …", "a test:docker project … the same cached and keyed target …", and "a second run of tests whose inputs did not change replays their result …".
- Mutation proof (write-test's `mutate.mjs`, mutants in memory in `dist/test/plugin.js`, 2026-11-30): each of the four tests fails for the break it claims. Dropping `process.platform`, `process.arch` or `process.version` from the runtime command fails the first test on the output of `sh`. Deleting `DOCKER_HOST` alone, or both engine inputs, fails the second and third. `cache: false` fails the second, the third and the fourth (the fourth sees `ran\nran\n`: the second run executed). Quoting the runtime expression fails the second and the third on the exact key. Removing the ignore line from the fourth test's workspace fails it. For the proof, `src/testing/workspace.ts` gives `nx` the two variables of the mutant, and only in a proof run.
- In zukhruf, all 55 test targets resolve to `cache: true` with these inputs after the `nx.json` change (`nx graph`, 2026-11-30).
- Not proven: a run on `cmd`, since no Windows runner runs these tests; the exact key of the second test is the guard against a quoted expression.
