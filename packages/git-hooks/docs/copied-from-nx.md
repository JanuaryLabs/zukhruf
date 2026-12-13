# Code copied from @zukhruf/nx

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## The move of a pin to a new version, in its own style

- Places: `PIN` and the loop over the pins in `src/newest-release.ts` (`pinsOf`, which `movedPins` and `peerPins` read), and `PIN` and the loop of `packages/nx/src/migrations/update-0-8-117/move-zukhruf-pins-in-project-manifests.ts` (the source, #5688).
- Same: the regular expression of an exact, `^` or `~` pin of one version, and the rule: a pin of a named package moves to the new version in its own style; a spec without a style, such as `file:` or `workspace:`, stays; a peer range stays.
- Differs: the packages and the version. The migration moves the packages of the `packageGroup` of `@zukhruf/nx` to the version of `@zukhruf/nx` in the root `package.json`, in each nx project, with the nx devkit. `NewestRelease` moves each package of a scope to the version of its own `latest` dist-tag, in each project with a lockfile of its own and its workspaces, and it moves `optionalDependencies` too. The migration logs a peer range that excludes the version; `NewestRelease` does not.
- Until a third place needs it (#7026), a fix in one copy goes into the other, and the commit names both files.
