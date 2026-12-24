# The npm-release generator writes the CI and the npm release of a library repo

Amended on 2026-12-24 (#8378) for decisions 2.2 and 4: `affected-range` has no input `tested-tags` any more, and a release tag is never its base (root [ADR 0007](../../../../docs/adr/0007-release-does-not-wait-for-ci.md)). The generated workflow gives it no input. When `check-and-test.yml` is there, the generator keeps it with no warning, because the file needs no line for the release. Existing repos lose the line through the migration `delete-tested-tags-from-affected-range` of `@zukhruf/nx` (#10192), because GitHub's runner prints "Unexpected input(s)" for an input that the action no longer declares: a step at `@main` loses an empty `tested-tags`, and a step pinned to another ref keeps it and gets a next step.
Amended on 2026-12-13 (#7081): decision 2.2's `ci.yml` also takes the full run by hand of zukhruf's root [ADR 0015](../../../../docs/adr/0015-a-ci-run-started-by-hand-tests-every-project-with-no-cached-result.md): a `workflow_dispatch` run uses `nx run-many` on every project with `NX_SKIP_NX_CACHE=true`, skips `affected-range`, and has a concurrency group of its own. The owner approved it on 2026-12-13, because a run by hand that tests only what changed repeats the last push run. Amended on 2026-12-13 (#8035) a second time, after ezzabuzaid/capricious's first Release run failed with "Release group \"**default**\" matches no projects": `nx-release-version` reports nothing to release when the release group matches no project, as in a new repo before its first public package, and `release.json` sets `version.fallbackCurrentVersionResolver: "disk"`, so a repo's first release, with no `release/*` tag yet, starts from the package.json versions.

Amended on 2026-12-23 (#9654), after elt 4786c66e, a `feat` that only added a private package, released 15 public packages as 0.24.49: `release.json` also sets `pluginsConfig["@nx/js"].projectsAffectedByDependencyUpdates: "auto"` (decision 9).

Amended on 2026-12-24 (#9902, #9896, #9906): the CI workflow of decisions 2.2, 4 and 5 is `.github/workflows/check-and-test.yml`, named `Check and test`, with the job `check-and-test`. Neither workflow sets `NX_PARALLEL` (decisions 2.1 and 2.2), because `setup-workspace` sets it to 100% for the job. The `dokploy` generator and this one render one template, `checkAndTestYml` in `src/generators/dokploy/files.ts`. It takes only what differs on purpose: the triggers and the concurrency, the `env`, the OpenTofu steps, the `affected-range` step and the nx command.

Status: Accepted 2026-12-06 by the owner (#7081, #7386, #4677), after the paper was shown in full. The owner asked for this ADR before a go, ruled that `perf` is a patch in every repo (#4677), that only elt moves onto the generator now and its switch is the live proof, and that Nx moves to 24.1.1 first (#7384).

## Context

**A library repo gets no release.** The preset writes only root files ([ADR 0009](./0009-a-preset-and-an-init-generator-start-a-repo-from-nothing.md)). The `dokploy` generator writes CI, but only for a deployed `node-app` ([ADR 0011](./0011-the-dokploy-generator-writes-the-gitops-delivery-of-a-node-app.md)). So neveragain (2026-12-03) and littlebit (2026-12-06), both libraries only, have no `.github/` and cannot publish. `@neveragain/signals` is not on npm.

**Four copies exist** (read 2026-12-06; research `~/.claude/scratch/research/7081-library-release-generator.md`):

- `release.yml`: elt and sdk-it are byte-identical; zukhruf and deepagents differ from them only in `NX_PARALLEL: 100%` (both), zukhruf's local action paths and Zig step, and deepagents' consumer-install check. Each step calls a zukhruf action: `setup-workspace`, `nx-release-version`, `release-tag`, `nx-release-publish`, with the secret `NPM_ACCESS_TOKEN`.
- `ci.yml`: elt, sdk-it and deepagents share one core (pull request and push to main, `affected-range` with `tested-tags: ''`, background `nx sync:check`, `prettier --check` and zizmor, then `nx affected -t lint typecheck test build`). Each adds parts of its own kind: elt a SQL Server and a darwin job, sdk-it Bun, deepagents Docker and a junit report.
- `.github/zizmor.yml`: `unpinned-uses: '*': ref-pin` in all four.
- The release block: zukhruf, deepagents and sdk-it extend `@zukhruf/nx/release.json`; elt keeps its own block, which adds `perf` → patch.

That is four places, past the third (Rule of Three), so the shared parts move into a generator.

**A private repo cannot publish today.** `nx-release-publish` sets `NPM_CONFIG_PROVENANCE: 'true'` (`.github/actions/nx-release-publish/action.yml:16`). npm refuses provenance from a private repo: "Provenance generation is not supported for private repositories" (docs.npmjs.com/trusted-publishers), and an explicit flag fails with 422 `Unsupported GitHub Actions source repository visibility: "private"`. neveragain and littlebit are private.

**Nx's `extends` is a shallow merge** (`readNxJson` returns `{...base, ...local}`; #4677 research). A local `release` key replaces the whole preset block.

## Decision

1. **The generator is `@zukhruf/nx:npm-release`. It takes no options.** The scope comes from the root package name ([ADR 0009](./0009-a-preset-and-an-init-generator-start-a-repo-from-nothing.md) decision 5). Each value that differs between the copies has one repo behind it, so it is not an option; the repo edits its own file.

2. **It writes four things, each only when missing; the repo owns each file afterwards** ([ADR 0015](./0015-an-opentofu-module-of-zukhruf-holds-the-dokploy-delivery-and-the-dokploy-generator-writes-infra-once.md) decision 7). A later change to the template reaches repos only through a migration ([ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md)).
   1. `.github/workflows/release.yml`: elt's file, plus `env: NX_PARALLEL: 100%` (zukhruf `ci.yml:31`, #6729). The actions are called at `JanuaryLabs/zukhruf/.github/actions/<name>@main`, the ref policy of ADR 0015 decision 1.
   2. `.github/workflows/ci.yml`: the shared core above, with `NX_PARALLEL: 100%` and the concurrency comment of zukhruf `ci.yml:9-19` (CI reports; the release does not wait for it). It has no `NODE_ENV` and no `npm_config_include`: no library copy has them.
   3. `.github/zizmor.yml`: the shared `ref-pin` rule.
   4. `nx.json`: `"extends": "@zukhruf/nx/release.json"`.

3. **It stops with an error when `nx.json` has a `release` key or another `extends`**, and names the key. A silent write would drop the shared policy (shallow merge). The repo removes its own block first; that is elt's path in decision 7.

4. **When `ci.yml` is there, it keeps it and warns** with the lines a releasing repo needs (`tested-tags: ''`). A repo that ran `dokploy` first keeps its deploy CI.

5. **The Nx cache.** `ci.yml` gets the shared cache wiring of [ADR 0025](./0025-a-migration-and-the-dokploy-template-wire-ci-to-the-shared-nx-remote-cache.md) (`environment: nx-cache` on push, the server and token inputs of `setup-workspace`), as the dokploy template does. `setup-workspace` runs with no cache when the server variable is empty, so a repo that is not a consumer of nx-cache loses nothing. A probe in littlebit, a private repo on GitHub Free, ran a push job with `environment: nx-cache` on 2026-12-06 (run 47654136984, littlebit ffd15c7): the job passed, and GitHub created the environment. So the wiring never fails a job, and the generator writes it in every repo. On GitHub Free a private repo cannot limit the environment to `main`, so the write token that the nx-cache consumers stack puts there is not limited to `main` either; that is a reason for nx-cache, not for this generator.

6. **`nx-release-publish` sets provenance from the repo's visibility:** `NPM_CONFIG_PROVENANCE: ${{ github.event.repository.private && 'false' || 'true' }}`. A public repo keeps provenance; a private repo publishes without it. The action decides, not the generator, because it is a fact of npm that holds with no host (#7386).

7. **`release.json` gets `perf` → patch** (owner, 2026-12-06), so the policy is one block for every repo. elt then removes its `release` block, its `release.yml` and its `zizmor.yml`, runs the generator, and keeps its own `ci.yml` (extra jobs, and #7387 rewords its comment). elt's next release is the live proof. sdk-it and deepagents move later.

8. **The README says what only the owner can do:** add the repo secret `NPM_ACCESS_TOKEN` (a granular npm token that can publish the scope), and own the npm org of the scope. The generator checks neither.

9. **`release.json` sets `pluginsConfig["@nx/js"].projectsAffectedByDependencyUpdates` to `"auto"`** (#9654). nx release gives the files of each commit to `filterAffected`, the function that finds the projects a commit touches. The default of `@nx/js` is `"all"`: each change of `package-lock.json` touches every project. A new private package adds its workspace link to the lock file, so its `feat` commit released every public package. With `"auto"`, Nx compares the two versions of the lock file and touches only the projects that depend on a changed npm package. A workspace link is not an npm package. A `fix` commit that moves the locked version of a dependency of a public package still releases it. `packages/nx/src/release.test.ts` proves the three cases with `nx release version`.

## Considered options

- **Options for extra targets, excludes, timeouts, Zig or Bun.** Rejected: each has one repo's value (strike 1), and write-once lets that repo edit its file.
- **A `provenance` option on the generator.** Rejected: provenance follows the repo's visibility, a fact the action reads at run time.
- **Merge into an existing `release` key.** Rejected: Nx's `extends` is shallow, so any local key hides the shared block; an error makes the repo choose.
- **Trusted publishing (OIDC) now.** Not in this ADR: it needs 2FA on the npm account and a published package (#4064). Decision 6 keeps working when it lands.
- **Release steps inline in each workflow.** Rejected before, in zukhruf root ADR 0009.

## Consequences

- neveragain and littlebit publish with one generator run and one secret.
- A change to `release.json` reaches zukhruf, deepagents, sdk-it and elt at once, `perf` included.
- A repo that extends the file must not set `affected.legacy: true`, which the Nx 24 migration `enable-legacy-affected` writes. The old selection finds projects, not tasks: with `"auto"`, a change of only the eslint version tests 1 of 93 projects (measured on elt, #9654). The task selection, which is the default, still selects lint, typecheck, test and build.
- A commit that removes an npm package from the lock file still touches every project: Nx finds no project graph node for that package and falls back to `"all"` (nx 24.1.1, `lock-file-changes.js`).
- A `pluginsConfig` key in the `nx.json` of a repo replaces the one of the file, because `extends` is a shallow merge. That repo must set `"auto"` itself.
- elt's next `perf:` commit releases a patch, as before; zukhruf's, deepagents' and sdk-it's now do too.
