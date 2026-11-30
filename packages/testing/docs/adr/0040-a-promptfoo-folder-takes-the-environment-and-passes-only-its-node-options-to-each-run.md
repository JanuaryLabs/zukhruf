# A promptfoo folder takes the environment and passes only its NODE_OPTIONS to each run

Status: Accepted 2026-11-30 (backlog #6773, #6775).

Decision-makers: the zukhruf session 520c231c found the gap and measured the options (#6112 S2.4, #6775). Ezz chose the shape on 2026-11-30, on the split between a required environment input and a required `nodeOptions` string: "Required environment: create({ files, environment: process.env }); it keeps only NODE_OPTIONS from it; like testing ADR 0007's database fixtures; the NODE_V8_COVERAGE half is dropped".

`PromptfooFolder` runs the promptfoo CLI in a child process with a minimal environment: `HOME`, `PROMPTFOO_CONFIG_DIR`, the switches of promptfoo and the caller's `env`. Thus no run reaches the user's `~/.promptfoo` or an API key of the test process. That environment also dropped `NODE_OPTIONS`. `NODE_OPTIONS` carries the instrumentation of the test run into each Node process that the run starts, for example the mutation prover's `--import` of its module load hook (#6775). Without it, the code that promptfoo runs (a provider, an assertion, an extension) runs the original code. A probe put a throw into `RetrievalProvider.callApi` of `@zukhruf/mteb` through the mutant hook, and mteb's promptfoo tests stayed green (#6773). Thus no test that drives a real promptfoo run can be mutation-proven.

The package is `layer:island`: it does not read `process.env` (root ADR 0001). The folder cannot take `NODE_OPTIONS` from `process.env` itself.

## Decision

`PromptfooFolder.create({ files, environment })` takes a required `environment`, the environment of the test process, such as `process.env`. Of it, the folder keeps only `NODE_OPTIONS`. `run()` puts that value into the environment of each run, before the folder's own values and the caller's `env`. When the environment has no `NODE_OPTIONS`, the run has none. Nothing else of the environment reaches promptfoo.

The input has the type and the name of the database fixtures' input ([ADR 0007](./0007-a-database-fixture-takes-the-environment.md)): `environment: Environment`, here the `Environment` of `@zukhruf/process`. A test that must not depend on the `NODE_OPTIONS` of its process gives an environment that it builds itself ([ADR 0009](./0009-a-test-never-changes-the-environment-of-its-process.md)).

## Considered Options

- **Read `process.env.NODE_OPTIONS` in `run()`.** It breaks the island rule of the package (root ADR 0001).
- **A required `nodeOptions` string.** The caller then picks the variable that carries the instrumentation. The environment input keeps that knowledge in the folder, and has the shape of the database fixtures.
- **Pass the whole environment.** An API key or the `~/.promptfoo` of the test process then reaches promptfoo. The folder exists to prevent this.
- **Also pass `NODE_V8_COVERAGE`.** Not needed: Node copies `NODE_V8_COVERAGE` into the environment of each child itself, also when the child gets an environment of its own (measured for #6775 through execa with `extendEnv: false`, `/bin/sh` and `/usr/bin/env`).

## Consequences

- Each caller gives `environment: process.env`. The 8 calling files of `@zukhruf/evals` and `@zukhruf/mteb` do so.
- A test run's `--import` in `NODE_OPTIONS` loads in each promptfoo run. A loader of the test run that fails in a child, for example one with a path relative to the test's folder, now fails promptfoo too.
- The caller's `env` comes last, so `env: { NODE_OPTIONS: … }` replaces the value of the environment.
- Go's testscript does the same: it gives its scripts a minimal environment, but passes `GOCOVERDIR`, so the coverage of a child is kept. Other launchers of zukhruf that build a minimal environment for code under test, such as the `workspace()` helper of `@zukhruf/nx`, can take the same rule (#6775).

## Confirmation

- The test "of the environment that the folder is given, only NODE_OPTIONS reaches the child, with its value" in [src/promptfoo/promptfoo-folder.test.ts](../../src/promptfoo/promptfoo-folder.test.ts) gives `{ NODE_OPTIONS: '--no-deprecation', SECRET: … }`. A provider writes what it sees. It was red before the change (`nodeOptions: null`) and is green after it. The test asserts that `SECRET` does not arrive.
- The test of the exact keys of the child's environment gives `environment: {}` and keeps its key list, so the folder adds no variable of its own.
- The write-test mutation prover (coding 1.8.19, mutants in memory) broke `promptfoo-folder.ts` four times, and each test failed on its assertion: `NODE_OPTIONS` left out of the run's environment, the whole given environment passed, `process.env` read instead of the given environment (the run got the prover's own `--import`), and an empty `NODE_OPTIONS` added when the environment has none. All four were CAUGHT.
