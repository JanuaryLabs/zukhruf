# The version check reads the version Node loads

Status: Accepted on 2026-12-02 (#6984). Ezz chose "Node's resolution".

Amended on 2026-12-25 (#7975, #10195). The check is `checkInstalledVersion` (`src/nx-policy/installed-versions.ts`), which `projectManifestCheck` calls; `withInstalledVersions` is gone. (1) It also runs in a project without a build target; only a workspace root without one is left out. (2) In a bundled app, the installed version must also be in the range of each workspace package that the app bundles and that loads the package, unless that package has a version in its range in its own folder, which the bundler can inline (ADR 0005, "Two majors in one app"). (3) Its fix does not write a version that such a package refuses. The app then asks for the right version and the install is old, so the finding stays until `npm install` runs. Without (3), one `--fix` wrote the range of the bundled package and then replaced it with the version that was still installed.

Nx's `dependency-checks` takes each package's installed version from the project graph (`@nx/eslint-plugin` 24.0.6, `dependency-checks.js:92`, `:256`). The graph reads only the root `package-lock.json`. In agent-plugin, `coding/skills/automations/scripts` is outside the root `workspaces` and installs `@zukhruf/fs` 0.8.304 from its own lockfile. The root lockfile has 0.8.300. Linted from stdin, with no file changed:

- `"@zukhruf/fs": "^0.8.304"`, the correct range, was reported: "does not contain the installed version … 0.8.300".
- `"@zukhruf/fs": "0.8.300"`, a range that misses what the project loads, was not reported.

So the project had to keep stale ranges to pass. `withInstalledAliasVersions` already corrected one case of the same error: for an `npm:` alias, whose graph version is the alias, it read the version from the `package.json` that Node resolves from the manifest.

## Decision

`withInstalledVersions` (`src/nx-policy/installed-versions.ts`) wraps Nx's rule in `island/dependency-checks` and `manifest/dependency-checks`:

- It passes `checkVersionMismatches: false` to Nx's rule. Nx's missing and obsolete checks do not change.
- For each entry of `dependencies`, `peerDependencies` and `optionalDependencies`, the range must hold the version of the `package.json` that `module.findPackageJSON` resolves from the linted manifest. The fix writes that version.
- It does not check a range that `semver.validRange` rejects (`file:`, `workspace:`, `catalog:`, an `npm:` alias, a dist-tag), a package that is not installed (`ERR_MODULE_NOT_FOUND`), or a package in `ignoredDependencies`. The repo's `checkVersionMismatches: false` turns it off.
- It runs only where Nx's rule returns listeners: a `package.json` of a project in the cached graph that has a build target.

`withInstalledAliasVersions` is deleted, because the new check covers the alias case.

## Considered Options

- **Read the project's own lockfile when the root `workspaces` do not list it**, as #6984 first proposed. It adds a second special case beside the alias, and it filters only Nx's reports, so the stale `"0.8.300"`, which Nx never reports, still passes. It also misses a package that npm nests under a workspace package.
- **Filter Nx's reports with Node's version, for every report.** It removes the false reports, but a filter sees only what Nx reports, so it cannot add the missed ones.
- **Node's resolution for every declared dependency.** One fact, the version that runs, for every layout. **Chosen.**

## Consequences

- A range is now checked even when the code does not import the package, because the check reads the manifest, not the imports.
- In a workspace that hoists every package, Node resolves the root `node_modules`, so the results are the same as before. In zukhruf, `npx nx run-many -t lint --skip-nx-cache` stayed green after the change.
- A lint before `npm install` checks no versions, because Node finds no package.

Amended 2026-12-02 (#7013): the last consequence holds only when no `node_modules` above the project has the package. Before a project with its own lockfile runs its own install, Node walks up to the root `node_modules` and checks the range against the root's copy. So a lint of such a project runs after its install: agent-plugin's `automations:lint` depends on its `install` target, and `@zukhruf/git-hooks` installs each lockfile of the commit in the snapshot where its `dependencies` step lints.

Amended 2026-12-02 (#3757, Ezz gave the go): an alias spec `npm:<name>@<range>` is no longer skipped. The rule checks its range against the installed version, and the fix keeps the alias (`npm:left-pad@1.3.0`). An alias with no range is still not checked. Before, a stale alias range such as `npm:typescript@7.1.0-beta` with 7.2.0 installed passed.
