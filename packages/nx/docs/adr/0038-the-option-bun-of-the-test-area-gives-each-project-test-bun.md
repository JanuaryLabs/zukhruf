# The option bun of the test area gives each project test-bun

Superseded in part on 2026-12-26 (#10240) by the owner, for the form of the command (Decision 1), the key (Decision 3) and the consequence "A named file does not narrow the run". A small runner starts `bun test`, a test file after `--` replaces the paths, and the key also has the runner's files, the Node version and `NODE_OPTIONS` ([ADR 0041](./0041-a-named-test-file-narrows-test-bun-through-a-runner-that-node-starts.md)).

Status: Accepted 2026-12-24 (backlog #9910).

Decision-makers: Ezz, who chose the option `bun: true` (2026-12-24); the session of #9910, on the paths and the ignore patterns.

semantic-layer runs the tests of each project on Bun beside Node, with a `test-bun` that it writes in its own `targetDefaults`. The projects that have tests are the ones that `@zukhruf/nx/test` already finds, so the target belongs here.

What `bun test` 1.5.0 does with a path, measured on 2026-12-24:

| Argument             | Files that run                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `src`                | Each test file with `src` anywhere in its path, also `mysrc/m.test.ts` and `fixtures/inner/src/i.test.ts` |
| `./src`              | Only the test files under `src`                                                                           |
| `.`                  | The test files of every folder but hidden ones, also a nested project's                                   |
| `./src/**/*.test.ts` | None: it takes no glob, and exits 1                                                                       |

A test file of Bun is also `*.spec.*`, `*_test.*`, `*_spec.*` and `*.test.{tsx,jsx,cjs}`. This repo keeps suites that call a live service in `*.network.spec.ts` beside the tests, so a folder alone would run them.

## Decision

With `{ "plugin": "@zukhruf/nx/test", "options": { "bun": true } }`, each project that gets `test` also gets `test-bun`. Without the option nothing changes.

1. **The command** is `bun test --parallel --concurrent --timeout=<timeout> --path-ignore-patterns=… {args} <paths>`, in the project root. `<timeout>` is the plugin's `timeout`. `--concurrent` runs the tests of a file at the same time, as the runner does on Node ([ADR 0026](./0026-the-test-runner-starts-every-file-at-once-and-runs-the-tests-of-a-file-at-the-same-time.md)).
2. **The paths** are `./<folder>` for each top-level folder with test files, and `./<file>` for each test file directly in the root. With two ignore patterns for the names above, the run has the test files that `test` selects.
3. **The key** has the file inputs and the Docker engine inputs of `test` ([ADR 0023](./0023-the-test-target-is-cached-keyed-by-node-platform-cpu-and-docker-engine.md)), `bun --revision`, the platform and the CPU type that Bun prints, and `BUN_OPTIONS`, which reaches every Bun process of a run. It has no `NODE_OPTIONS` and no file of the Node runner.
4. **It has no outputs**, as it writes no report, and `flags` does not reach it: those are flags of `node --test`.

## Considered Options

- **`.` for test files directly in the root.** REJECTED. It runs every folder, also a nested project's.
- **Bare folder names, as in semantic-layer's own target.** REJECTED. They match a part of any path.
- **Each test file by its path, with no ignore patterns.** REJECTED. The command, and so the cache key, would list every test file of a project.

## Consequences

- The caller passes flags of `bun test` after the target: `nx run <project>:test-bun --shard=1/4` or `--test-name-pattern=login`. A named file does not narrow the run, as Bun adds it to the paths.
- A repo that sets the option needs `bun` on the PATH.
- `bun test` runs without the runner of this package, so it takes no permit of the machine ([ADR 0030](./0030-a-test-file-runs-on-a-permit-of-the-machine-that-its-run-lends-it.md)), does not run the last failed tests first ([ADR 0027](./0027-the-test-runner-runs-the-tests-that-failed-in-the-last-run-first-then-every-other-test.md)) and writes no JUnit file.
