# Code copied from @zukhruf/nx

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## The move of a pin to a new version, in its own style

- Places: `parsePin` of `packages/nx/src/migrations/pin.ts` (the source, #7026), which two migrations of `@zukhruf/nx` call, `packages/nx/src/migrations/update-0-8-117/move-zukhruf-pins-in-project-manifests.ts` (#5688) and `packages/nx/src/migrations/update-0-8-828/move-test-collection-to-capricious.ts` (#11270), and `PIN` and the loop over the pins in `src/newest-release.ts` (`pinsOf`, which `movedPins` and `peerPins` read), the one copy left.
- Same: the rule: an exact, `^` or `~` pin of one version of a named package moves to the new version in its own style; another spec, such as `file:` or `workspace:`, stays; a peer range stays.
- Differs: how a version is read. `parsePin` gives the text after the operator to `semver.valid`. `PIN` is a regular expression: it misses a prerelease with a hyphen (`0.1.86-rc-1`), a `v` prefix, build metadata and white space, and it takes `01.2.3`, `1.2.3-01`, `1.2.3-a_b` and a number above the safe integers, which semver refuses. Backlog item #11463 makes this package stop hand-writing semver.
- Differs: the packages and the version. The migration of #5688 moves the packages of the `packageGroup` of `@zukhruf/nx` to the version of `@zukhruf/nx` in the root `package.json`, in each nx project, with the nx devkit. `NewestRelease` moves each package of a scope to the version of its own `latest` dist-tag, in each project with a lockfile of its own and its workspaces, and it moves `optionalDependencies` too. The migration logs a peer range that excludes the version; `NewestRelease` does not.
- It stays a copy by [root ADR 0001](../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md) rule 4: `@zukhruf/nx` would give each user of the hooks its dependencies and four peers for three lines (#7026). A fix in one copy goes into the other, and the commit names both files.
