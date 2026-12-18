# The helper is built on a Mac outside build, and a macOS job publishes the package

Status: Proposed 2026-12-18 (context-compiler #9177).

Decision-makers: to be decided by the maintainer, who asked to see the change of the release workflow before it is committed (2026-12-18).

The helper needs `swiftc` and the macOS SDK ([ADR 0003](./0003-a-helper-process-pushes-the-events-as-json-lines.md)). Three places build zukhruf, and two of them run Linux:

- The pre-push hook builds each pushed commit in a snapshot on the developer's machine, which is the Linux devbox here (`BuildOptions` of `@zukhruf/git-hooks`, target `build`).
- The Release workflow runs on `ubuntu-latest`, and its `preVersionCommand` runs `nx run-many -t build --projects=tag:npm:public` (`packages/nx/release.json`). It does not wait for CI (root ADR 0007).
- CI's darwin job runs every target of the projects tagged `platform:darwin` on `macos-latest` (root ADR 0005). GitHub has few hosted Macs: on run 44769332904 no Mac came in 15 minutes (#5009).

The native libraries of sqlite-open and retrieval build in the `build` graph on Linux, because Zig cross-compiles (sqlite-open ADR 0006). The helper cannot.

## Decision (proposed)

- The project has a `helper` target that runs `swiftc` and writes `dist/helper/zukhruf-power-events`. `build` does not depend on it, so the pre-push hook and the Release job on Linux build the TypeScript as for any package. `test` depends on `helper`, so the darwin job builds and tests it.
- The Release job on `ubuntu-latest` publishes every package but `@zukhruf/powerd`, as today.
- A second job of the Release workflow, `release-darwin`, on `macos-latest`, `needs` the first one. It checks out the same commit, versions the workspace as the first job did, runs `helper` and `build` for powerd, checks that the helper is in the package, and publishes `@zukhruf/powerd` at that version. The tag is already made by the first job, so nothing reaches npm without its tag.

## Considered Options

- **The whole Release job on `macos-latest`.** One job, no new steps. But a missing Mac holds the release of every package, not only of powerd.
- **A macOS job that builds the helper and passes it to the Linux release as an artifact.** The Linux job then waits for a Mac too, with the same cost as above.
- **Commit the built helper.** A binary in git that no build proves, and one that a change of the Swift source can leave stale.
- **Build the helper on the consumer's Mac at install.** It needs Xcode on each machine that installs the package, and fails in a single executable application.
- **A separate macOS release job for powerd.** This option is proposed: a missing Mac delays only powerd, and the next push publishes it.

## Consequences

- `release.yml` gets the `release-darwin` job, and the publish of the first job leaves out `powerd`.
- When no Mac comes, powerd's version on npm lags one release behind the other packages until a later Release run publishes it.
- The tarball check ("the helper is in the package") is a step of the job, so a release can never publish powerd without its helper.

## Confirmation

- To be added after the maintainer's ruling: the workflow change, and the first Release run that publishes powerd with the helper (`npm view @zukhruf/powerd` and `npm pack` of the published version list `dist/helper/zukhruf-power-events`).
