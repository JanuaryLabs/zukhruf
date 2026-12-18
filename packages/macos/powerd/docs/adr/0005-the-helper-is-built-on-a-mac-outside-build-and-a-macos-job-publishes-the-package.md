# The helper is built on a Mac outside build, and a macOS job publishes the package

Status: Accepted 2026-12-18 (context-compiler #9177).

Decision-makers: the maintainer, on the release shape. He first asked "We first need to understand how NX solves this problem natively.", and after the research below he chose "release-darwin, biome shape" (2026-12-18). The zukhruf session of 2026-12-18 decided the rest from the leaders' workflows.

The helper needs `swiftc` and the macOS SDK ([ADR 0003](./0003-a-helper-process-pushes-the-events-as-json-lines.md)). Three places build zukhruf, and two of them run Linux:

- The pre-push hook builds each pushed commit in a snapshot on the developer's machine, which is the Linux devbox here (`BuildOptions` of `@zukhruf/git-hooks`, target `build`).
- The Release workflow runs on `ubuntu-latest`, and its `preVersionCommand` runs `nx run-many -t build --projects=tag:npm:public` (`packages/nx/release.json`). It does not wait for CI (root ADR 0007).
- CI's darwin job runs every target of the projects tagged `platform:darwin` on a Mac (root ADR 0005). GitHub has few hosted Macs: on run 44769332904 no Mac came in 15 minutes (#5009).

The native libraries of sqlite-open and retrieval build in the `build` graph on Linux, because Zig cross-compiles (sqlite-open ADR 0006). The helper cannot.

Nx has no native way to run a task on another operating system (research record nx-cross-os-native-artifact, 2026-12-18, Nx 24.1.1):

- The project schema has no field for the operating system; Nx selects projects by tag, as zukhruf does with `platform:darwin`.
- The shared cache can carry a file built on a Mac to Linux, because the operating system is not in the cache key. But Nx has no mode that replays from the cache or fails: on a miss, Linux runs `swiftc` and fails. The Release job does not read the cache, and it starts before CI's darwin job could write the entry.
- Nx Cloud's hosted workers have no macOS machine. "Bring Your Own Compute", which adds a GitHub Mac as a worker, needs Nx Cloud Enterprise, and root ADR 0014 keeps zukhruf on its own cache.

The leading native-binary projects build on a Mac in a CI job and publish from a job that needs it: nrwl/nx (`publish.yml`: a `macos-latest` leg per target, a GitHub artifact, one publish job that `needs` every leg), oxc, rolldown and swc. biome releases on each push to main, as zukhruf does, and its `publish-cli` waits for the Mac builds while `publish-js-api` does not (`biomejs/biome` `release.yml:382-384`, `:508-509`): only the package that needs a Mac waits for one.

## Decision

- The project has a `helper` target that runs `xcrun swiftc` and writes `dist/helper/zukhruf-power-events`. `build` does not depend on it, so the pre-push hook and the Release job on Linux build the TypeScript as for any package. `test` depends on `helper`, so the darwin job builds and tests it.
- The tag `release:darwin` names a project whose published files only a Mac builds. powerd has it; launchd and tcc do not, because a Linux runner builds them.
- The `nx-release-publish` action takes an optional input `projects`, an Nx project pattern (the `--projects` syntax), with the default `*`. The Release job publishes `*,!tag:release:darwin`.
- The job `release-darwin` of the Release workflow runs on `xcode-27` and `needs` the Release job. It checks out the same commit, versions it with `nx-release-version` (the Release job tagged the commit, so the action writes that tag's version again), runs `helper` for `tag:release:darwin`, checks with `packs-every-export.mjs` that `npm pack` holds each file that the package's exports name, and publishes `tag:release:darwin`.
- The darwin job of CI moves from `macos-latest` (macOS 26) to `xcode-27` (macOS 27), because the helper targets the newest macOS only.

## Considered Options

- **The shared Nx cache carries the helper to Linux.** No cache-only mode, a miss fails, and the release does not wait for CI.
- **Nx Cloud workers on a Mac.** Nx Cloud Enterprise only, against root ADR 0014.
- **The whole Release job on a Mac.** One job, but a missing Mac holds the release of every package.
- **A Mac job that passes the helper to the Linux release as an artifact**, as nrwl/nx does. Every package then waits for a Mac too.
- **Commit the built helper.** A binary in git that no build proves.
- **Build the helper on the consumer's Mac at install.** It needs Xcode on each machine, and fails in a single executable application.
- **A separate macOS release job for the packages that need a Mac**, as biome. This option was selected.

## Consequences

- Each release waits for a Mac in `release-darwin`, because zukhruf's packages share one fixed version. When no Mac comes, the other packages are on npm already, and powerd's version lags until the Release run of a later push publishes it.
- A package can never reach npm without a file that its exports name: the pack check fails the job first.
- The darwin CI job and `release-darwin` run on the `xcode-27` image: macOS 27.0.1 with Xcode 27 (runner-images, 2026-12-16).

## Confirmation

- `findMatchingProjects` of Nx 24.1.1 over the workspace graph: `*,!tag:release:darwin` selects 69 of 70 projects without powerd, and `tag:release:darwin` selects `[powerd]` (2026-12-18).
- `packs-every-export.mjs` on powerd with no built helper fails with "@zukhruf/powerd does not pack dist/helper/zukhruf-power-events.", and passes for tcc (2026-12-18).
- zizmor 1.33.1 with `.github/zizmor.yml` reports no findings for `release.yml` and `ci.yml` (2026-12-18).
- The first Release run with `release-darwin`, 50303675303 on ece37bbe (2026-12-18): the release job published the other packages at 0.8.658, and `release-darwin` built the helper in 7 m 43 s, logged "@zukhruf/powerd packs every file of its exports.", published `@zukhruf/powerd@0.8.658` with `dist/helper/zukhruf-power-events` (116.8 kB), and saw it on the registry after 76 s. The tarball that npm serves holds the helper, a Mach-O file (`cf fa ed fe`).
- CI run 50303675312, darwin job on `xcode-27`: the JUnit file of powerd lists 17 tests and no failure or skip, among them the three that run the real helper (its state against pmset, its end at disposal, and its run from an app bundle re-signed with the hardened runtime).
- The same CI run found that `publish.mjs` read the selection from a `PROJECTS` environment variable, which CI's test shards also set, so the release-publish tests selected no project; since 28dd0a76 the script takes `--projects`, and a test proves the selection.
