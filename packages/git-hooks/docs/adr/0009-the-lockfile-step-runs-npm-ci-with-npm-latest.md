# The lockfile step runs `npm ci --dry-run` with npm@latest, not with the npm on PATH

Amended on 2026-12-13 (#8092): the working-tree install is no longer `npm ci`. `npm ci` deletes the entries of each `node_modules` after it validates the lockfile and before `reify` fetches a tarball (`npm-ci:rm` in `lib/commands/ci.js` of npm 12.2.3), and it has no flag that keeps them. So a fetch that failed after a step's commit (a tarball that the CDN did not serve yet, a disk error, a network drop) left a checkout whose `.husky/pre-push.ts` could not load `@zukhruf/git-hooks` (`ERR_MODULE_NOT_FOUND` in littlebit, 2026-12-13). `npm install` reifies through the same `reify` of `@npmcli/arborist`, which renames each folder it replaces aside and moves it back when a later action throws (`rollbackRetireShallowNodes` and `rollbackCreateSparseTree` in `lib/arborist/reify.js`). Now `Push.installWorkingTree` runs, in each folder, `npx --yes npm@latest ci --dry-run --ignore-scripts --no-audit --no-fund`, which keeps npm's check that the lockfile holds each `package.json` (it validates before its `--dry-run` branch; `--ignore-scripts` because `npm ci` runs the root `preinstall` after that branch), then `npx --yes npm@latest install --no-save --ignore-extension --include=dev --no-audit --no-fund`: `--no-save` writes no `package.json` and no lockfile (`saveIdealTree`), and `--ignore-extension` leaves the root's `.npm-extension` unrun, as `npm ci` does. When either fails, the step's message names the lockfile, says that `node_modules` keeps the packages it held before, names `npx --yes npm@latest ci --include=dev` to run in the folder once the cause is fixed, and carries npm's output. The cost is one more npm run for each lockfile, which reads the lockfile and fetches nothing, and a package already at its locked version is kept where `npm ci` would unpack it again. Moving each `node_modules` aside by hand was rejected: it repeats the rollback that `reify` has. A trial install in a snapshot before the commit, as `NewestRelease` has since #8090, does not cover it: the install of the working tree can still fail after a trial passed. `src/merge-upstream.test.ts` proves it with a registry that answers 404 for the incoming tarball: before the change, `node_modules/probe-dep` was gone (`ENOENT`).

Status: Accepted 2026-12-10. Extended 2026-12-10 (the owner, #7740): the install of a snapshot with packages runs npm@latest too; see [The snapshot install](#the-snapshot-install). Extended 2026-12-10 (the owner, #7743): the working-tree install of `MergeUpstream` and `NewestRelease` runs npm@latest too; see [The working-tree install](#the-working-tree-install).

Decision-makers: the owner, 2026-12-10 (#7717): no npm version number in package.json, so `NoNumericPins` stays as it is and no `devEngines` floor is added; the gate uses npm@latest, the npm that the `pins` policy names and that CI installs.

npm 12 records each `patchedDependencies` patch in the lockfile: it writes `lockfileVersion: 4` and a `patched` entry (the path and the integrity of the patch file) on the patched package. Its `npm ci` refuses a lockfile that lost that entry: "package.json declares a patch for … that the lock file does not record" (`lib/utils/validate-lockfile.js` of npm 12.2.3), and it validates before the `--dry-run` branch (`lib/commands/ci.js`). npm 11 does not know the field: it reads a version 4 lockfile without a complaint and writes it back without the entry, and its `npm ci` accepts the result.

On 2026-12-09 an `npm install` with npm 11.21.3, the npm on the devbox PATH, dropped the `patched` entry of zukhruf's `nx@24.1.1` patch. `LockfileSync` ran `npm ci --dry-run` with the npm on PATH, so the gate passed; a person caught it. CI installs `npm@latest` (`.github/actions/setup-workspace/action.yml`) and would have failed there. An earlier case, 5c61c373, reached CI.

## Decision

`LockfileSync` runs the dry run as `npx --yes npm@latest ci --dry-run --ignore-scripts --no-audit --no-fund --prefer-offline` in the snapshot of the staged commit. The npx flags come before the package spec; the flags after it go to `npm ci`.

- **`--yes`** installs npm@latest into the npx cache without a prompt. Without it, npx asks on a terminal, and a commit from a terminal would wait.
- **No `--prefer-offline` for npx.** libnpmexec (`lib/index.js` of npm 11.21.3, `getManifest`) reads the manifest of a tag such as `latest` with `preferOnline: true`, a revalidation of the cached packument, unless `prefer-offline` is set, which wins in npm-registry-fetch and reads the cached packument however old it is. A cached npm@latest is reused while the tag still names it: npx compares the `resolved` of the installed npm with the manifest. When the registry moves `latest`, the next run installs the new npm once into the cache, and the runs after it reuse that. With the network down, the revalidation falls back to the cached packument (a probe through an unreachable proxy ran the cached npm 12.2.3). With `--prefer-offline` for npx, `latest` would stay at the version in the cached packument until some other command refreshed it, which is the stale npm this ADR removes.
- **`--prefer-offline` for `npm ci`** stays: the dry run reads the packages from the npm cache first, as before.

A probe on the devbox, 2026-12-10, with npm@latest cached: `npx --yes npm@latest --version` took 0.84 to 1.01 s, `npx --yes --prefer-offline npm@latest --version` 0.51 s, and `npm --version` 0.04 s. The revalidation costs about 0.4 s on each commit that changes a `package.json`, `package-lock.json` or `.npmrc`.

When the dry run refuses, the step runs `npx --yes npm@latest --version` once and names that npm in the message: `npm ci does not accept the staged package-lock.json (npm 12.2.3 ran it)`. A reader on npm 11 learns that their own `npm ci` is not the one that judged. When npx itself fails, the message says `npm@latest`. Each fix in the step's messages is `npx npm@latest install`, since an `npm install` with an older npm on PATH drops the entry again.

### The snapshot install

The install of a snapshot with packages (`src/snapshot/installs.ts`) runs `npx --yes npm@latest ci --ignore-scripts --no-audit --no-fund`, and `npx --yes npm@latest rebuild <names>` after it, with the same npx flags as the dry run. npm 11 does not apply the patches of `patchedDependencies`: on the devbox (npm 11.21.3) the install held each patched package unpatched, so a step that ran the commit's code saw other files than CI, which installs npm@latest. `npm ci` has no `--prefer-offline` here, as before: it reads the cache by the integrity of the lockfile.

### The working-tree install

When `MergeUpstream` or `NewestRelease` moves a lockfile of the working tree, `Push.installWorkingTree` runs `npx --yes npm@latest ci --include=dev --no-audit --no-fund` in each project whose lockfile changed, with the same npx flags as the dry run (#7743, the owner 2026-12-10). With the npm on PATH (npm 11.21.3 on the devbox), a merge that brought a lockfile with a `patchedDependencies` patch installed the dependency unpatched, so the commands of the repo loaded other files than CI. The three places share one module, `src/npm/npm-latest.ts`: the command `npx` and its leading arguments `--yes npm@latest`.

## Considered Options

- **A `devEngines.packageManager` floor (`>=12`) in the root package.json.** npm 11 refuses `npm install` and `npm ci` with it (a probe of the research), so it would stop the install itself, not only the commit. The owner ruled out a number in package.json (2026-12-10). Rejected.
- **`packageManager: "npm@12…"`.** npm does not read it; Corepack does, and Corepack is not on the devbox PATH. `NoNumericPins` refuses a numbered one. Rejected.
- **A check of its own that each `patchedDependencies` key has a `patched` entry.** It repeats what npm 12's `npm ci` validates, and it would fall behind the next field that npm adds. Rejected.
- **Keep the npm on PATH.** The gate then judges with whatever npm the machine has, and passes a lockfile that CI refuses. Rejected.

## Consequences

- The first commit on a machine with no cached npm@latest downloads it, about one tarball; each later commit makes one conditional request to the registry.
- The gate judges with the npm that CI uses, not the npm that wrote the lockfile. A person on an older npm sees the fix as `npx npm@latest install`.
- Nothing stops the install itself: an `npm install` with npm 11 still drops the entry. The commit stops, and the fix writes it back.
- The tests of the hook set `HOME` to a temp folder, so each test that reaches the dry run fills its own npm cache with npm@latest from the registry.
- npx gets npm@latest from the registry of the repo's `.npmrc`. A repo whose registry does not serve `npm`, such as a private registry that does not mirror npmjs, fails the lockfile dry run and the snapshot install; it must mirror `npm` in its registry.

## Confirmation

`src/lockfile-sync.test.ts` commits, through the real hook, a package.json with `patchedDependencies` for `left-pad@1.3.0` and a version 4 lockfile whose `node_modules/left-pad` has no `patched` entry. The commit stops with npm's "declares a patch for left-pad@1.3.0 that the lock file does not record", and the message names the npm that ran it. With the dry run back on the npm on PATH (npm 11.21.3 on the devbox), the same commit passes, and the test fails.

`src/snapshot-packages.test.ts` ("the install has each file of the commit that npm reads") commits a dependency with a `patchedDependencies` patch, and a step of the hook reads the patched file in the snapshot's install. With the install back on the npm on PATH (npm 11.21.3 on the devbox), the file is unpatched and the test fails.
