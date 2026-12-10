# A stage is stale when a content fingerprint of what it used changed

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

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

- `typescript` or `oxc-resolver` is a dependency, chosen at build time.
- The cost of hashing large inputs and of walking the installed tree is not measured. The `FileStamp` shortcut of `@zukhruf/fs` waits for a need.

## Confirmation

- Gradle records each input's path and content hash, and turns off caching for actions it cannot identify; it hashes the runtime classpath.
- wireit 0.15.0 records the platform and Node's version, and runs a script that is not fully tracked at every call (`lib/fingerprint.js` lines 110-130).
- jake 13.0.3 compares modification times (`lib/task/file_task.js` lines 44 and 108).
- Early cutoff: Mokhov, Mitchell and Peyton Jones, "Build Systems à la Carte" (2018).
- The tests to write: one test for each reason (`test.each`), an edit two imports deep, a package version in a `node_modules` fixture, `import(expr)`, a glob that gains a file, an output edited and deleted; an upstream that writes the same bytes gives `cutoff`; an input edited during the run is stale at the next plan.
