# A stage is stale when a content fingerprint of what it used changed

Changed 2026-12-25 (#10294): a path that goes through a file, such as `out/a.txt` when `out` is a file, counts as a missing file. The system gives `ENOTDIR` for it, not `ENOENT`, and that error left `plan` and `run` as it was.

- **An input or an output at such a path is missing,** so the stage is stale with the reason `deleted` when the lock records the file. The stage can then put the path right. An output that is still at such a path after the run is a `MissingOutputError`. Ninja 1.13.1 also takes both codes as a missing file ([`src/disk_interface.cc`](https://github.com/ninja-build/ninja/blob/v1.13.1/src/disk_interface.cc#L225) line 225).
- **A code module at such a path is `unresolved`,** as a relative import of it was already. Node 26.15.0 gives `ERR_MODULE_NOT_FOUND` for both.
- **The lock is the exception: a lock path through a file still ends `plan` and `planPrune` with `ENOTDIR`, and `run` and `prune` with the `MissingError` of the file lock.** No run can write a lock there. An empty lock would make `plan` say that no stage ever ran, and `planPrune` say that nothing is left to delete.

Superseded in part on 2026-12-12 (#8008) for the runtime. The runtime is no longer part of a stage's fingerprint; a stage that depends on it puts it in its definition ([ADR 0010](./0010-the-runtime-is-not-part-of-a-stages-fingerprint.md)).

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

Changed 2026-12-18 (#9200): the resolver's export conditions are those of the running process, not an option of `Pipeline`. A host had to repeat the `--conditions` it was started with, and a host that passed none resolved a workspace package to its build while Node ran its source. Node gives the conditions only to a resolve hook, so the package registers a sync hook with `module.registerHooks` (Stability 1.2 since Node 25.4.0 and 24.13.1) for one `import.meta.resolve('node:path')`, reads `context.conditions` and removes it. On Node 26.14.0, `node -C @capricious/source` gives `node`, `import`, `module-sync`, `node-addons`, `@capricious/source`; `--no-addons` drops `node-addons`; `NODE_OPTIONS=--conditions=foo` adds `foo`. The list holds Node's own conditions, so the resolver no longer appends `node`, `import` and `module-sync`, and it now has `node-addons` when Node has it. The `conditions` option is removed with no replacement.

Changed 2026-12-15 (capricious #8280): a package is fingerprinted by its installed bytes, not by its version, and the lock is format 2 ([ADR 0011](./0011-a-package-is-fingerprinted-by-its-installed-bytes.md)).

Changed 2026-12-10 (step B of #7756): the resolver is `oxc-resolver` 11.25.0, and the imports are read with `oxc-parser` 0.162.0. The probe compared each resolver with Node's own `import.meta.resolve(specifier, parent)` (`--experimental-import-meta-resolve`, the same conditions) for every import of a closure:

| Closure                                                                        | Imports | `oxc-resolver` | TypeScript 6.0.2 `resolveModuleName`, NodeNext | Time, oxc / TypeScript |
| ------------------------------------------------------------------------------ | ------- | -------------- | ---------------------------------------------- | ---------------------- |
| zukhruf `packages/evals/src/index.ts`, `@zukhruf/source` (57 files)            | 108     | 108            | 105                                            | 3 ms / 5 ms            |
| retrieval-eval `apps/scifact/systems/sqlite-bm25.ts`, `@retrieval-eval/source` | 9       | 9              | 3                                              | 0 ms / 3 ms            |

TypeScript answers the `.d.ts` that it type checks against, not the `.js` that Node runs, and an untyped package's types come from another package (`@types/…`). The newest TypeScript, 7.0.2, exports no `resolveModuleName`: only `version` and an `unstable/sync` API. `oxc-resolver` matches Node once the legacy `main` of a package with no `exports` looks up extensions and index files (`@stdlib/blas-ext-base-gsumpw` has `"main": "./lib"`). `oxc-parser` gives the static imports and re-exports with their `type` marks, and the `import()` calls, so no second parser is needed. The code identity of SciFact's `sqlite-bm25` system (3 own modules and 195 installed packages, through the installed-tree walk) takes 11 ms to 19 ms for each call on this machine.

Changed 2026-12-10 (step C of #7756): the canonical JSON of a definition is the npm package `canonicalize` 5.1.0 (RFC 8785, by an author of the RFC), not a hand-written function; every definition of the tests and of this README hashes to the same bytes as before. It refuses NaN, an infinity and a lone surrogate, which the hand-written function wrote as `null` or as an escape. CommonJS is untracked code: `oxc-parser` 0.162.0 lists only the ES module requests (`staticImports`, `staticExports`, `dynamicImports`); a `require()` is only a call in the AST, and `createRequire(import.meta.url)` or `module.require` gives it any name, which only scope analysis could follow, and its resolution is CommonJS's (the `require` condition, extension and index lookup), a second resolver. So a module that Node runs as CommonJS (`.cjs`, `.cts`, `"type": "commonjs"`, or no `"type"` and no `import` or `export`, as Node's syntax detection decides) gives `why: 'commonjs'`, and a call of `require`, of `createRequire` or of a member named `require` in an ES module gives `why: 'require'`. Both make the stage stale at every call.

Decision-makers: the zukhruf session of #7756, from the leaders below.

A stage's result depends on its settings, its code, the runtime, its input files, and whether its outputs are still the ones it wrote. A checkout or a copy changes modification times, so a time says nothing about content. Code that a stage declares by hand misses the helper that someone forgot (retrieval-eval ADR 0002).

## Decision

- Every fingerprint is a sha256 of content. A definition is hashed as canonical JSON (sorted keys, no spaces), as DVC's `dict_md5`.
- The code identity is found, not declared: the static import closure of the stage's entry modules. A module whose real path has no `node_modules` segment is hashed by content; a module under `node_modules` is a package, recorded by name and version, and the package walks the installed tree from it to record every nested name and version. The runtime is Node's version, the platform and the architecture.
- The resolver is chosen at build time by a probe: TypeScript's `resolveModuleName` with NodeNext and the export conditions, or `oxc-resolver`.
- The inputs are fingerprinted before the run and the outputs after it. An input edited during the run is stale at the next call.
- A missing or edited output makes the stage stale.
- Code that cannot be known (`import()` of an expression, an unresolved specifier, a non-file URL) makes the stage stale at every call, with the reason `untracked-code`.
- A status reports every reason, in DVC's order: lock format, definition, runtime, code, inputs, outputs.
- A stage downstream of a stage that will run is checked again after it. When the upstream wrote the same bytes, the downstream stage is cut off.

## Considered Options

- **Modification times (Make, MSBuild, jake).** A checkout changes them.
- **Code files declared in each stage (DVC).** A forgotten helper reuses an old run.
- **Loads traced with `module.registerHooks`.** Keys come from declared dependencies, not from traced reads, and one process loads many stages.
- **The git commit.** An uncommitted edit does not change it.
- **The function's source text (Snakemake, Prefect).** It misses what the function calls.
- **The lockfile entries of the closure (Turborepo, Nx).** A parser for each package manager's lockfile. The installed tree is what runs, for every package manager.
- **Inputs hashed after the run (DVC at commit).** An input edited during the run would be recorded as used.
- **Always run after an upstream ran (Turborepo, Nx).** Wastes a paid stage when the upstream's bytes did not change.

## Consequences

- `oxc-resolver` and `oxc-parser` are dependencies, chosen at build time (see "Changed" above).
- The cost of hashing large inputs and of walking the installed tree is not measured. The `FileStamp` shortcut of `@zukhruf/fs` waits for a need.

## Confirmation

- Gradle records each input's path and content hash, and turns off caching for actions it cannot identify; it hashes the runtime classpath.
- wireit 0.15.0 records the platform and Node's version, and runs a script that is not fully tracked at every call (`lib/fingerprint.js` lines 110-130).
- jake 13.0.3 compares modification times (`lib/task/file_task.js` lines 44 and 108).
- Early cutoff: Mokhov, Mitchell and Peyton Jones, "Build Systems à la Carte" (2018).
- The tests to write: one test for each reason (`test.each`), an edit two imports deep, a package version in a `node_modules` fixture, `import(expr)`, a glob that gains a file, an output edited and deleted; an upstream that writes the same bytes gives `cutoff`; an input edited during the run is stale at the next plan.
