# The test runner is a package of its own, apart from Nx

Status: Proposed 2026-12-03 (backlog #7062).

Decision-makers: the owner, who chose "a new runner package" over keeping the runner in `@zukhruf/nx` and over a package for the selection only, then the name `@zukhruf/test-runner` and a public package (2026-12-03); the zukhruf session c0ef1e38, which found the facts below.

The runner of the `test` target lives in `@zukhruf/nx`: `src/test/run.ts`, `concurrent-tests.ts`, `concurrent-node-test.ts` and `test-file.ts`. These files import only Node's own modules and `@zukhruf/process`. None imports Nx. They decide `node:test` matters: which files run, how many start at once, how the tests of a file run (`@zukhruf/nx` ADR 0026). The plugin, `src/test/plugin.ts`, is the only Nx part: it gives each project the target, its command and its cache inputs.

Two more facts:

- A project without Nx that wants these rules must install the Nx plugin package. WindTunnel is one: its `package.json` runs `node --test`, and it has no `nx.json`.
- In zukhruf, the cache key of a test target holds no file of the runner, because no project depends on `nx` for its tests (#7054).

The leaders keep the runner apart from the library that tests import. Go has the `go test` command and the `testing` package. .NET has `Microsoft.Testing.Platform` ("the core platform … to run any test", NuGet 2.5.3) and the MSTest, xUnit and NUnit frameworks. zukhruf already has the library side: `@zukhruf/testing`.

## Decision

The runner is the package `@zukhruf/test-runner` in `packages/test-runner`, in the tool layer (`std:tool`, root ADR 0001), with the bin `test-runner`.

- These files move from `@zukhruf/nx` to it: `run.ts`, `concurrent-tests.ts`, `concurrent-node-test.ts`, `test-file.ts`, their tests, and the decision of `@zukhruf/nx` ADR 0026 with its open item #6828.
- `@zukhruf/nx` keeps `plugin.ts` and its ADRs 0004, 0005 and 0023. Its command starts the bin of `@zukhruf/test-runner`, and the target lists the runner as an input (#7054).
- The new behavior of ADRs 0002 to 0006 is built here, after the move.

## Considered Options

- **Keep the runner in `@zukhruf/nx`.** A project without Nx must install the Nx plugin package to run `node:test` files.
- **A package for the selection only, beside the runner in `@zukhruf/nx`.** One concept, "how the `node:test` files of a project run", splits across two packages, and the runner stays in the Nx package.

## Consequences

- `@zukhruf/nx` depends on `@zukhruf/test-runner`. The command of the `test` target changes; `nx run <project>:test` does not.
- `@zukhruf/nx` ADR 0026 gets a status paragraph that points here, and the README sections "What the test target runs", "The tests of a file run at the same time" and "Run one file or one test" move here in part.
- The runner no longer needs `--test` in its command: the bin passes it to Node itself.

## Confirmation

- The imports of the four files, read on 2026-12-03: `node:async_hooks`, `node:os`, `node:vm`, `node:path`, `node:url`, `node:module`, `node:timers/promises`, `node:util`, `node:test`, `@zukhruf/process` and `./test-file.ts`.
- `go help test` (go1.24.0) describes the test cache of the `go test` command. The NuGet descriptions of `Microsoft.Testing.Platform` 2.5.3 and `Microsoft.Testing.Extensions.Retry` 2.5.3.
- The tests that move with the files must pass unchanged in the new package before the plugin starts the bin.
