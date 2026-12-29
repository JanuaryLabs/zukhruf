# The workspace root is a project that lints the files no other project holds

Tests changed on 2026-12-30 (#11966): the test of the target of the root, with its ignore patterns, and the test of a root with no ESLint config are deleted. "the lint of the workspace root fails on a file that no project holds and passes over a file of a project" stays.

Status: Accepted 2026-12-16 (backlog #5653).

Update 2026-12-16: the later step of the Consequences is done in 0.8.587. `@zukhruf/git-hooks` no longer has `MarkdownChecks` or `WorkflowChecks`, zukhruf's CI has no separate lint of the root files, `init` writes neither step, and the migration `remove-root-lint-hook-steps` takes both out of a repo's `.husky/pre-commit.ts`. The migration `rename-root-package-that-names-a-project` (0.8.586) renames a root `package.json` whose name another project has.

Update 2026-12-18 (#9291): the root command also ignores what the root `.gitignore` and `.nxignore` ignore. `eslint .` walked the gitignored folders: in sdk-it it linted `.test-workspaces/` (6853 problems, 4479 errors, all there) and once stopped with ENOENT on a test workspace that a test was removing. Nx leaves those files out of its file map, so out of the `default` input, and a cached result could not see them change. ESLint 10 reads no ignore file and has no `--ignore-path`; its own way is `includeIgnoreFile` in a flat config. The plugin owns the command, so it reads both files with that `includeIgnoreFile` (of `@eslint/config-helpers`, a dependency of `@zukhruf/nx` since #9375), and puts one `--ignore-pattern` for each before the project roots, quoted for the shell when it holds a glob; no repo changes its `eslint.config.mjs`. A command from `git ls-files` was rejected: it needs a Git checkout, a pipe and `xargs`, and a tracked file deleted on disk stops ESLint. A nested `.gitignore` is not read. With the change, sdk-it's root lint covers 9 files with 0 problems.

Decision-makers: the owner, who chose on 2026-12-16 a root project that `@zukhruf/nx/lint` makes, over a root `project.json` in each repo, more hook steps and `implicitDependencies`. The rest follows from the sources and the probes below: the command, the inputs, one target for each `targetName`, the fixed config names and no `lint:overrides` on the root.

`nx affected -t lint` lints only the files of a project. Nx gives a file to the deepest project root above it, and no project holds the root docs (`docs/`, `README.md` and the other root `*.md` files), `.github/**` and the root manifests (`package.json`, `package-lock.json`, `nx.json`). `@nx/eslint/plugin` gives the workspace root no lint unless the root has a `src` or `lib` folder (`node_modules/@nx/eslint/dist/src/plugins/plugin.js:323`), and [ADR 0003](./0003-which-roots-get-targets.md) gave the root no targets. So nothing in Nx lints these files. Two steps of `@zukhruf/git-hooks` patch the gap at commit time: `MarkdownChecks` lints each staged Markdown file and `WorkflowChecks` each staged workflow under `.github`. zukhruf's CI runs `npx eslint package.json package-lock.json nx.json .github` (`.github/workflows/ci.yml:101-104`). A file that is not staged, or a commit made with `--no-verify`, is never linted by the hooks, and every other repo would have to copy the CI step.

Facts, probed on Nx 24.1.1 on 2026-12-16:

- A plugin that returns the root `.` makes a project, and Nx names it from the `name` of the root `package.json`. `nx show projects --affected --files=README.md` lists it, and a file under a package stays with that package.
- In zukhruf, `eslint .` with one `--ignore-pattern=<root>/` for each of the 65 project roots lints 26 files, with 0 errors.

## Decision

`@zukhruf/nx/lint` returns the root `.` as a project when the workspace root has a flat ESLint config (`eslint.config.{js,mjs,cjs,ts,mts,cts}`, the names of `eslintFlatConfigFilenames` in `@nx/eslint/dist/src/utils/flat-config.js`). The root gets one target for each `targetName` of the `@nx/eslint/plugin` entries, `lint` by default, which:

- runs `eslint .` in the workspace root, with one `--ignore-pattern=<root>/` for each other project root, a root inside another root too (`packages/sqlite/open`), so no file is linted twice;
- is cached with no outputs;
- has the inputs `default` (the files of the root project), the packages of `@zukhruf/eslint` and the `test.json` of `@zukhruf/nx` ([ADR 0006](./0006-lint-inputs-from-the-eslint-package.md)), each root flat config, and `externalDependencies` on `eslint`;
- has no `dependsOn`. The root gets no `lint:overrides`: its bin would check every project under the root again.

The plugin returns no `name`, so Nx names the project from the root `package.json`. A root with no flat ESLint config gets no project. The plugin reads the six names itself: the `./internal` export of `@nx/eslint` holds them, but its load added 128 ms to each graph in a probe (after `@nx/eslint/plugin` was loaded, 2026-12-16), and it would make `@nx/eslint` a peer of `@zukhruf/nx`.

## Considered Options

- **A root project made by `@zukhruf/nx/lint`.** ACCEPTED (the owner, 2026-12-16). Every repo that lists the plugin gets it with the package, and the ignore list comes from the same project roots that the plugin already reads ([ADR 0003](./0003-which-roots-get-targets.md)), so it cannot drift.
- **A root `project.json` in each repo with its own lint target.** REJECTED. It is a copy in each repo, and its ignore list drifts each time a project is added or moved.
- **More steps of `@zukhruf/git-hooks`.** REJECTED. A hook runs only at commit time, only on staged files, and `git commit --no-verify` skips it. `nx affected` and the Nx cache never see the result.
- **`implicitDependencies` from the root to each project.** REJECTED. `targetDefaults.lint.dependsOn` has `^build` in 12 repos, so the root lint would build every project first.
- **One target named `lint`, whatever `targetName` the `@nx/eslint/plugin` entries give.** REJECTED. A repo whose entry names its target `eslint` would get a root `lint` beside the `eslint` of its projects, and `nx affected -t eslint` would skip the root.
- **The six config names from the `./internal` export of `@nx/eslint`.** REJECTED. See the Decision: 128 ms more on each graph, and a new peer.

## Consequences

- `nx affected -t lint` lints a change to a root doc, a workflow or a root manifest. zukhruf's CI step `Lint the root package.json, the lockfile and the workflows` and the hook steps `MarkdownChecks` and `WorkflowChecks` repeat that work now; removing them is a later step.
- The root project's name is the `name` of the root `package.json`, and it must not equal the name of another project. When both names come from `package.json` files, Nx stops with "multiple projects named". When the other name comes from a `project.json`, Nx stops with no error and drops that project: on 0.8.585 elt's graph had no `packages/elt` (its `project.json` names it `elt`, as the root `package.json` does), and `nx show project elt` gave the root with only `lint` (measured 2026-12-16). A migration of a later step renames such a root to `@<name>/source`.
- A repo's `targetDefaults.lint.options.command` replaces the root command too, as targetDefaults come after the plugins ([ADR 0003](./0003-which-roots-get-targets.md)). Such a repo lints its root files with its own command.
- `zukhruf/no-line-citation` reads `git ls-files`, a dependency that no lint target declares as an input, so a rename can change the verdict of a cached doc lint (#8751).
- The root still has no `format:check` of its own files (#8753).

## Confirmation

- Tests in `packages/nx/src/lint/plugin.test.ts`, through `nx show project` and `nx run` on a temporary workspace: the root gets `lint` with `eslint .`, cwd `.`, cache, no outputs, no `dependsOn`, no `lint:overrides`, and an ignore pattern for each root, `packages/sqlite/open` and `tools/scripts` included; the root lint fails on `debugger;` in `tools/release.js` and passes over the same line in `packages/a/release.js`; a root with no ESLint config is no project. Six mutations of `dist/lint/plugin.js` (no ignore patterns, a `dependsOn` on `lint:overrides`, another cwd, a root project with no config, no `mjs` in the config glob, no cache) were all caught (2026-12-16).
- In zukhruf: `nx show projects --affected --files=README.md` gives `["zukhruf"]`, and `nx run zukhruf:lint --skip-nx-cache` passes.
- Graph time of `NX_DAEMON=false NX_CACHE_PROJECT_GRAPH=false nx show projects` in zukhruf: 1.8 to 2.6 s with the `./internal` load, 1.4 to 1.8 s with the fixed names (three or four runs each, 2026-12-16).
