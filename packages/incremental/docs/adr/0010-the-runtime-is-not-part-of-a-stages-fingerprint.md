# The runtime is not part of a stage's fingerprint

Status: Accepted 2026-12-12 (backlog #8008).

Decision-makers: Ezz chose to drop the runtime on 2026-12-12 ("Drop it"), on the evidence below.

[ADR 0005](./0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md) put the runtime, Node's version, the platform and the architecture, into every stage's fingerprint, after wireit 0.15.0. A host commits its lock, and reads it on other machines: retrieval-eval's lock was written on a Linux devbox and is read on a macOS Mac mini, with Node on the LTS alias. Each switch made every stage stale, also a stage of several hours whose output is byte-identical.

## Decision

- The fingerprint has no runtime. A lock entry has no `runtime` field, and a status has no `runtime` reason.
- A stage whose result depends on the runtime puts the values in its definition, which is hashed already, such as `node: process.versions.node.split('.')[0]` and `platform: process.platform`. A change of one makes the stage stale with the reason `definition`.
- The lock format stays version 1. The parser reads only the fields it knows, so an old entry's `runtime` is ignored, and the next write of the entry drops it.

## Considered Options

- **Keep the runtime in the key (ADR 0005, wireit).** wireit keeps its fingerprint in `.wireit/`, which its README tells you not to commit, so it never meets another machine through git. A committed lock does.
- **Record the platform only (Pants).** Pants splits its cache by platform; a committed lock has one entry for each stage, so this still reruns every stage on a switch.
- **Bump the lock format.** Every stage of every host lock would run again once, for no change of output.

## Consequences

- A committed lock stays valid on another machine and after a Node upgrade.
- A stage whose output does depend on the runtime and that does not declare it is not rerun on another runtime; its definition must say so.

## Confirmation

- Leaders (research ~/.claude/scratch/research/runtime-in-fingerprints-8008.md, 2026-12-12): Nx hashes no OS, arch or Node version and adds a runtime value only through a declared `{ "runtime": "<command>" }` input (nrwl/nx `packages/nx/src/native/tasks/hash_planner/mod.rs`, `hashers/hash_runtime.rs`); Turborepo's global hash has none (`crates/turborepo-task-hash/src/global_hash.rs`); Bazel's action key holds the declared platform properties, not the host (`remote_execution.proto`); DVC's `dvc.lock` entry is `cmd`, `deps`, `params` and `outs` (`dvc/stage/serialize.py`); Gradle tracks the Java major version only for compile and test, other values through `inputs.property`.
- Tests in `src/plan.test.ts`: a stage is up to date when Node's version, the platform or the architecture differs (3 cases), and stale with the reason `definition` when the Node major or the platform in its definition changes (2 cases). Mutation: putting the runtime back into the fingerprint, and no longer comparing the definition, were both caught.
