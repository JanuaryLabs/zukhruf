# @zukhruf/nx

This package is the Nx part of the monorepo standard. Each workspace copied the same Nx configuration into each project. This package gives that configuration one time, in areas. Each area has its own import path, and the package has no root entry point. Two [generators](#generators) write the root files of a workspace, four [app generators](#app-generators) add its projects, the [prisma generator](#prisma-generator) adds a db package, the [auth generator](#auth-generator) adds sign-in to a backend, the [dokploy generator](#dokploy-generator) adds the delivery of a backend, and the [npm-release generator](#npm-release-generator) adds the CI and the npm release of a library repo, and the [dataset generator](#dataset-generator) adds a dataset project that is a Hugging Face dataset. The [release configuration](#release) gives the release policy that `nx.json` extends. The lint rules stay in `@zukhruf/eslint`, and the Git hooks stay in `@zukhruf/git-hooks`. [Monorepo standard](#monorepo-standard) says where each rule of the standard lives, and why.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Areas

| Area             | Import path                | Status                                                                                                                                                                                                            |
| ---------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| format           | `@zukhruf/nx/format`       | This README                                                                                                                                                                                                       |
| test             | `@zukhruf/nx/test`         | This README                                                                                                                                                                                                       |
| lint             | `@zukhruf/nx/lint`         | This README                                                                                                                                                                                                       |
| api-report       | `@zukhruf/nx/api-report`   | This README (#8368)                                                                                                                                                                                               |
| portless         | `@zukhruf/nx/portless`     | Candidate (#3336): 14 projects in 3 repos                                                                                                                                                                         |
| opentofu, prisma | `@zukhruf/nx/<area>`       | This README (#3339)                                                                                                                                                                                               |
| mod              | `@zukhruf/nx/mod`          | This README (#8921)                                                                                                                                                                                               |
| dataset          | `@zukhruf/nx/dataset`      | This README (#9426)                                                                                                                                                                                               |
| generators       | `@zukhruf/nx:<name>`       | This README: `preset` and `init` (#3337); `node-app`, `react-app`, `pair`, `ui-package` (#3338); `library` (#7184); `dokploy` (#4603); `prisma` (#4604); `auth` (#4719); `npm-release` (#7081); `dataset` (#9426) |
| migrations       | `nx migrate`               | This README (#4818)                                                                                                                                                                                               |
| release          | `@zukhruf/nx/release.json` | This README (#4677)                                                                                                                                                                                               |
| test defaults    | `@zukhruf/nx/test.json`    | This README (#8509)                                                                                                                                                                                               |

The lint rules stay in `@zukhruf/eslint`. The `lint` area gives the inputs of the `lint` target (#3335), and a `lint:overrides` target that `lint` depends on (#7445).

## monorepo standard

The monorepo standard is the set of rules that each new Nx repo follows. The generators of this package write it. The Nx plugins of this package, the rules of `@zukhruf/eslint` and the steps of `@zukhruf/git-hooks` check it. It started as `docs/monorepo-standard.md` in whatisgoingon, which moved here in #4605. This section keeps only what no generator writes and no check runs: where each rule lives, the decisions with their reasons, the rules that are still prose, and the pitfalls. To read a rule that a generator writes, read the generator's section or its source.

### Where each rule lives

| Part of the standard                                                                                                                                                                                                                                                                               | Written by                                                                                                                                                                                                 | Checked by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tooling: npm workspaces, one exact version of the Nx family, TypeScript 7 with the TypeScript 6 API, exact root versions, `allowScripts`, peer `overrides`                                                                                                                                         | `init` ([`root-package-json.ts`](./src/generators/init/root-package-json.ts), [`versions.ts`](./src/generators/versions.ts)); `preset` refuses another package manager                                     | `manifest/nx-family-pinned` ([`@zukhruf/eslint`](../eslint/README.md#every-other-manifest)); [`NpmrcPolicy`](../git-hooks/README.md#decide-how-npm-installs-in-the-repo) (`legacy-peer-deps=false`, `strict-allow-scripts=true`); [`LockfileSync`](../git-hooks/README.md#keep-package-lockjson-in-step-with-each-packagejson); [`OneRuntimeCopy`](../git-hooks/README.md#keep-one-copy-of-each-runtime-package) (one `react`, `react-dom` and `zod`); [`InstallScriptsReviewed`](../git-hooks/README.md#decide-each-install-script) (`allowScripts` decides each install script, for every platform); `manifest/no-root-script` (only `prepare`); `manifest/no-globstar-workspace` (single-`*` workspace globs, no `**`) |
| Versions as LTS aliases: `.nvmrc` `lts/*`, `node:lts-*` images, `npm@latest`, no `engines` and no `packageManager`                                                                                                                                                                                 | `init` ([`files.ts`](./src/generators/init/files.ts)); the Dockerfiles of `node-app` and `prisma`; the workflows of `dokploy`                                                                              | [`NoNumericPins`](../git-hooks/README.md#refuse-a-node-or-npm-version-written-as-a-number)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Root files and the layout `apps/`, `packages/`, `tools/`                                                                                                                                                                                                                                           | `init` and `preset`: [What the generators write](#what-the-generators-write)                                                                                                                               | the `Format` step for the root files; `NpmrcPolicy` for `.npmrc`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| TypeScript: the Bundler base, and project tsconfigs that write to `out-tsc` with `rootDir: "src"`                                                                                                                                                                                                  | `init` (base and solution file); the app generators and `prisma` (project tsconfigs)                                                                                                                       | `erasableSyntaxOnly` (the compiler refuses enums, namespaces and parameter properties); `noUnusedLocals` and `noUnusedParameters` (the compiler reports unused code); `allowUnreachableCode: false` and `allowUnusedLabels: false` (it refuses code that never runs and a label that nothing uses); `noUncheckedSideEffectImports` (it refuses a bare import of a file that is not there); [`zukhruf/no-cross-project-paths`](../eslint/README.md#configs) (no `paths` alias between projects)                                                                                                                                                                                                                            |
| Nx: `nx.json` keys, plugins, target defaults, generator defaults; targets in the `nx` key of the project's `package.json`                                                                                                                                                                          | `init` ([`nx-json.ts`](./src/generators/init/nx-json.ts)); each app generator adds its wiring: [What only an app generator writes](#what-only-an-app-generator-writes)                                     | the `format`, `test` and `lint` areas, which no default may replace ([ADR 0001](./docs/adr/0001-inferred-targets-not-copied-defaults.md)); [`zukhruf/nx-project-json`](../eslint/README.md#configs): `no-missing-command-executor` (a shell target has an executor), `no-depends-on-project` (build order from the import graph), `no-duplicate-nx-key` (a key in `project.json` or in the `nx` key, not both)                                                                                                                                                                                                                                                                                                            |
| Format: `.prettierrc` and `.prettierignore`                                                                                                                                                                                                                                                        | `init`; `react-app` adds `prettier-plugin-tailwindcss`                                                                                                                                                     | `format:check`; the `Format` step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Lint: the root and the project `eslint.config.mjs`                                                                                                                                                                                                                                                 | `init` (root); each app generator and `prisma` (project)                                                                                                                                                   | the `lint` area; the configs of `@zukhruf/eslint`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Git hooks: `Sync`, `Format`, the manifest and lockfile steps, `MergeUpstream`, `NewestRelease` then `Build` of `lint`, `typecheck`, `build` and `api-report` on pre-push, `NxReleaseScope`, `NoBreakingChange`, `NoAttributionTrailer`, `ReleaseType`, `FixTest` and `ConsumerItems` on commit-msg | `init`                                                                                                                                                                                                     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Tests: `node:test` everywhere, Vitest in a Vite app, no lifecycle hooks, one command for Docker tests and the others, and a server tested from outside, over HTTP                                                                                                                                  | the `test` area; `react-app` (the Vitest block and its `test` target); `prisma` (the Docker test); `node-app` (the harness `src/testing/server.ts` and a test over HTTP), which `prisma` and `auth` extend | `zukhruf/no-other-test-runner`, `tests/no-test-lifecycle-hooks`, `tests/no-app-code-import`, `tests/no-backing-service-import`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Backend: Hono, terminus, evlog, OpenTelemetry traces and logs by OTLP to one endpoint, a local telemetry that an agent reads over MCP, zod env, sdk-it client, an image that runs an ESM bundle or the source, build sha                                                                           | `node-app`                                                                                                                                                                                                 | the `hono` and `env` configs; [`DockerfileInstallsFromLockfile`](../git-hooks/README.md#install-from-the-lockfile-in-a-dockerfile)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Web: React Router in data mode, Vite, Tailwind, React Compiler, Vitest; a UI library                                                                                                                                                                                                               | `react-app`; `ui-package`                                                                                                                                                                                  | `@zukhruf/eslint/react`, the `react-router` config and the `@zukhruf/eslint/tailwind` subpath                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Mobile: Expo                                                                                                                                                                                                                                                                                       | no generator: [Mobile with Expo](#mobile-with-expo)                                                                                                                                                        | [`@zukhruf/eslint/react-native`](../eslint/README.md#react-native-hermes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Pair of a web app and a backend                                                                                                                                                                                                                                                                    | `pair`                                                                                                                                                                                                     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Database: a Prisma 7 package on Postgres                                                                                                                                                                                                                                                           | `prisma`                                                                                                                                                                                                   | the `prisma` area                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Datasets: every dataset is a Hugging Face dataset from its first commit (a card with configs and splits, tagged `type:dataset`)                                                                                                                                                                    | `dataset`                                                                                                                                                                                                  | the `dataset` area, and `zukhruf/no-untagged-dataset` of `@zukhruf/eslint`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Agent workflow: the commands in `AGENTS.md`                                                                                                                                                                                                                                                        | `init` (`AGENTS.md`, `CLAUDE.md`)                                                                                                                                                                          | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Delivery: CI, deploy, encrypted OpenTofu state applied only by CI                                                                                                                                                                                                                                  | `dokploy`                                                                                                                                                                                                  | the `opentofu` area (`typecheck` with no secret, no `apply` target, [ADR 0007](./docs/adr/0007-opentofu-targets-from-environments-with-no-apply.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Release of a library repo: CI, npm release, zizmor                                                                                                                                                                                                                                                 | `npm-release`                                                                                                                                                                                              | `nx.json` extends `@zukhruf/nx/release.json` ([ADR 0031](./docs/adr/0031-the-npm-release-generator-writes-the-ci-and-the-npm-release-of-a-library-repo.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

### Decisions and their reasons

| Topic                 | The sources disagreed                                                                                       | The standard                                                               | Why                                                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web tests             | factory used Vitest and happy-dom; the zukhruf libraries used `node:test` only                              | Vitest in a Vite app, `node:test` everywhere else                          | The owner's decision of 2026-10-29. Vitest runs the app's own Vite config and transforms.                                                                                                                                                      |
| Vitest globals        | factory set `globals: true`                                                                                 | `globals: false`, and RTL's `cleanup()` in the `finally` of each test      | With `globals: true`, RTL registers an `afterEach`, which is a lifecycle hook.                                                                                                                                                                 |
| Root scripts          | factory had `build`, `check` and `lint` npm scripts; zukhruf, elt and context-compiler had only `prepare`   | only `prepare`                                                             | Each command runs through an Nx target.                                                                                                                                                                                                        |
| TypeScript            | factory used `typescript@6.0.3`; elt and context-compiler used TypeScript 7 with the TypeScript 6 API alias | TypeScript 7, with the TypeScript 6 API for typescript-eslint and `@nx/js` | The newest setup (elt, 2026-10-10), and it follows the Nx guide `nx.dev/docs/kb/typescript-7`. typescript-eslint peers on TypeScript `<6.1`.                                                                                                   |
| tsconfig base         | factory used Bundler resolution; zukhruf and elt use NodeNext                                               | Bundler for a workspace that bundles its apps                              | Different kinds of workspace. A workspace that Node runs from source uses `NodeNext` with `rewriteRelativeImportExtensions`; no generator writes it ([ADR 0009](./docs/adr/0009-a-preset-and-an-init-generator-start-a-repo-from-nothing.md)). |
| Expo                  | ipay used `@nx/expo` on Nx 21; bid and virtual-care wrote `run-commands`                                    | `@nx/expo/plugin`                                                          | The official plugin, with inferred targets (2026-10-29).                                                                                                                                                                                       |
| Infrastructure        | OpenTofu or Pulumi                                                                                          | OpenTofu with the state encrypted and committed, as text2sql v2 does       | The pattern of text2sql v2. CI is the only writer of the state, and it commits the state back with `[skip ci]`.                                                                                                                                |
| Deploy trigger        | text2sql deployed with a Dokploy webhook                                                                    | the release job calls the Dokploy API with the panel key                   | The fewest long-lived credentials (2026-10-29): the apply needs the panel key in CI anyway, so the webhook URL and the PAT that wrote it into the Actions secrets go.                                                                          |
| Delivery from day one | —                                                                                                           | a new repo ships from `main` before its first feature                      | The owner's rule of 2026-10-29. Nobody runs a deploy, an apply or a build by hand. The owner runs each command that writes a secret.                                                                                                           |

### Rules that are still prose

No generator writes these and no check runs them. Each one cost time once.

- Pass Nx flags through `npx nx`, never `npm exec`: npm eats the flags.
- Read each install script before you name it in `allowScripts`, and name a package with no version. [`InstallScriptsReviewed`](../git-hooks/README.md#decide-each-install-script) stops a script with no decision, on every platform, but not a wrong decision. The reasons so far: `esbuild: true`, because its postinstall links the native binary over the Node wrapper and downloads it when the platform package is missing; `nx: false`, because its postinstall only updates the Nx Cloud client and exits 0 on each error, and no repo uses Nx Cloud; `protobufjs: false`, because its postinstall only prints a warning about a version range (`@opentelemetry/sdk-node` brings it); `unrs-resolver`, `@parcel/watcher` and `fsevents` are native fallbacks.
- Add a package only for a real second caller.
- Fix each lint finding; no `warn` for later. A ban that names one repo goes in that repo's config, and a rule for each repo goes in `@zukhruf/eslint`. An ESLint config does not read the project graph when it loads ([ADR 0009 of `@zukhruf/eslint`](../eslint/docs/adr/0009-project-config-rules-read-the-file-not-the-graph.md) says why no rule checks it).
- No lint-staged: it put the files of other sessions into commits. Never `--no-verify` without asking.
- Test fixtures (a Docker database, an HTTP server, a temp folder, msw) come from `@zukhruf/testing`, and `await using` cleans them up.
- A React component of a library package is tested with `node:test`: the test registers a DOM with `@happy-dom/global-registrator`, then imports `react`, `react-dom/client` and the component from the built package. Node cannot load `.tsx`.
- `serve` of a backend with `--bundler=esbuild` runs the source with no `UI_ROOT`, so it has no UI route. With `--bundler=none` it runs in the image, whose UI route serves the web build of the last image build. In development the web app runs on the Vite dev server.
- NODE_ENV is `production` in every setup, and the generated code never reads it; each behavior that differs between setups has its own setting (`HOST`, `ALLOWED_ORIGINS`, `LOG_PRETTY`, `UI_ROOT`). The web `dev` and `serve` targets set `development` and its `test` target `test`, and so does the `test` of a ui-package ([ADR 0016](./docs/adr/0016-the-generated-code-reads-explicit-settings-and-never-nodeenv.md)).
- CI installs each tool that a target runs, for example OpenTofu for the `typecheck` of the infra project. It passed locally only because Homebrew had `tofu`.
- On a paid GitHub plan, move the deploy secrets into a `production` environment that only `main` can use.
- The owner does each one-time step: `gh auth refresh -s workflow` (a push of a workflow file needs the scope) and the repository secrets.

### Mobile with Expo

No generator writes a mobile app yet. This is the Nx 24 shape of 2026-10-29:

- `nx g @nx/expo:app apps/<name>`, with `@nx/expo/plugin`. Set `buildTargetName: "eas-build"`: a target named `build` would run `eas build` in the cloud from `nx run-many -t build` and from the pre-push `Build` step.
- The latest Expo SDK and `expo-router` (`main: "expo-router/entry"`, routes in `src/app/`). Install Expo modules with the inferred `install` target, so the versions match the SDK.
- After the generator: move its root `dependencies` (Expo, React, React Native) into the app manifest with real versions (it writes `"*"`), delete `jest-expo` and `@testing-library/react-native`, and delete `tools/scripts/eas-build-{pre,post}-install.mjs`. The one EAS hook of the app is `eas-build-post-install`, which runs the `sdk` target of the generated client, because EAS installs from Git.
- Root `overrides` pin `react` and `react-dom` to the version of the Expo SDK, and each app declares it. Two copies fail with "Invalid hook call".
- `app.json`: set `slug` and `scheme` by hand (the scoped project name is not valid there), `owner`, `android.package`, `ios.bundleIdentifier`, and `ios.infoPlist.ITSAppUsesNonExemptEncryption: false`, or each build waits for an export-compliance answer. Then `eas init --non-interactive --force` from the app folder.
- `eas.json`: `cli.appVersionSource: "remote"`, and a `base` profile that each profile extends, with `node` as an exact version (EAS accepts no alias; `NoNumericPins` leaves `eas.json` out). The app's `eas-build-pre-install` runs `npm install -g npm@latest`. EAS uploads what Git tracks, so each profile sets its `EXPO_PUBLIC_*` values in `env`.
- `metro.config.js` wraps the config in `withNxMetro`. Keep the name: `@nx/expo/plugin` finds an Expo project only by that file. It is CommonJS, so turn off `@typescript-eslint/no-require-imports` for it.
- `tsconfig.app.json` extends `["../../tsconfig.base.json", "expo/tsconfig.base"]` with `noEmit: false`, `outDir: "out-tsc"`, `rootDir: "src"` and `types: ["expo/types"]`.
- `src/env.ts` reads each `process.env.EXPO_PUBLIC_<NAME>` by name: Expo inlines only those static reads, so the backend's `safeParse(process.env)` does not work.
- `ios/` and `android/` come from `prebuild` and are ignored by Git. `app.json` is the source of truth.
- The app calls the backend through the generated client with `baseUrl` from `EXPO_PUBLIC_API_URL`. The client builds URLs with `new URL(path, 'local://')`, which only the `URL` of the Expo runtime accepts, so the client does not work in bare React Native. `start`, `serve`, `run-ios`, `run-android` and `export` depend on `^sdk`.
- Verify with what CI runs (`expo export`, `eas build --local --non-interactive`). `grep -a` on the `.hbc` files shows whether a string made it into the bundle.
- TestFlight from CI: `eas build --auto-submit --non-interactive` needs `submit.production.ios.ascAppId`. The owner creates the App Store Connect app once in the web UI and runs `eas credentials -p ios` once (build credentials, then an App Store Connect API key; the App Manager role is enough). EAS then creates the internal TestFlight group. "Couldn't switch to provider" can be a stale Apple session: run it again.

### Pitfalls

- After you move a project: `nx reset`, then `nx sync`, then diff the tsconfigs. A stale graph makes `sync` delete valid references.
- A phantom TS2307 or TS6305 comes from a stale `.tsbuildinfo`. Run `nx reset`; do not edit the references.
- An incremental `typecheck` can miss a `.tsx` call-site error after a move, and `tsc` does not see a bundler break. Verify with the real build.
- After you delete a workspace, delete its `extraneous` entries from `package-lock.json`. A commit that adds a package carries its lockfile entries and its root tsconfig reference.
- `@nx/esbuild`: `thirdParty` decides what is bundled; `additionalEntryPoints` duplicate shared classes and break `instanceof`, unless `esbuildOptions` has `splitting: true`, which gives the entries one shared copy (ADR 0042); an asset that the root `.gitignore` matches is dropped; a failed watch rebuild deletes the output. `generatePackageJson` throws in a TS solution workspace: install the project's own `package.json` from the root lockfile, `npm ci --omit=dev --workspace <package>` (`zukhruf/no-generate-package-json` of [`@zukhruf/eslint`](../eslint/README.md) reports it).
- `nx migrate --create-commits` runs `git add -A`. Read `migrations.json` first. `parallel` in `nx.json` takes only a number.
- A generator of Nx rewrites root files through an AST: it can drop the comments of `eslint.config.mjs` and add `@swc/helpers` again. Stage before a generator of Nx, and diff after.
- Nx applies a sync only in an interactive run. A piped or CI run stops with "The workspace is out of sync": run `npx nx sync`.
- When Nx detects an AI agent, it holds the output of a task until the task ends. Add `--output-style=stream-without-prefixes` to read a server while it runs.
- With no green CI run yet, `nrwl/nx-set-shas` falls back to `HEAD~1`, and `affected` sees only the last commit. zukhruf's `affected-range` action then takes the empty tree as the base, so every project is affected.
- On a Mac, Microsoft Defender has killed the `commit-msg` and `pre-push` hooks. A `pre-push` that dies with SIGKILL is that, not the build.
- A push takes as long as the lint, the type check and the format check of what the Nx cache does not hold: the `Build` of `init` runs `lint` and `typecheck` on each pushed commit, and `typecheck` depends on `format:check` (#8498, ADR 0033). A recorded push of capricious took 6.5 s, and one of deepagents, with 15 projects to lint, 201 s. A repo whose lint, types or format are red already stops at its next push until they are fixed. A repo with a Postgres db package needs Docker for a push that misses the cache.
- The macOS firewall in stealth mode drops LAN connections to `node`, even from the same Mac, so Expo's LAN URL times out in Expo Go. On the simulator, start with `-- --ios --localhost`.
- The TypeScript 6 alias ships no `tsserver.js`. The Claude Code TypeScript LSP then shows diagnostics only where its `typescript-language-server` brings a fallback tsserver (nixpkgs' wrapper brings TypeScript 5.9.3; Homebrew's brings none). Either way, `nx run <project>:typecheck` is the type check.
- zsh does not split an unquoted variable into words: `kill $pids` with `pids="1 2 3"` passes one argument.

## format

An Nx workspace formats its files with Prettier. The `format` area is an Nx inference plugin. It gives each project of the workspace two targets: `format`, which writes the files, and `format:check`, which only reads them. You list the plugin one time in `nx.json`. You do not copy targets into each project.

### Use it

You need Nx 23 or 24 and Prettier 3. `nx`, `@nx/devkit` and `prettier` are peer dependencies.

Add the plugin to `plugins` in `nx.json`. Then add `format:check` to the `dependsOn` of `typecheck` that the workspace already has:

```jsonc
{
  "plugins": ["@zukhruf/nx/format"],
  "targetDefaults": {
    "typecheck": {
      "dependsOn": ["lint", "format:check", "..."],
    },
  },
}
```

Keep the entries that are already in the list. A `dependsOn` array replaces the array of an earlier source, and only `"..."` keeps the dependencies that `@nx/js/typescript` gives `typecheck`.

zukhruf builds this package, so it lists the plugin by path: `"plugins": ["./packages/nx/src/format/plugin.ts"]`. The package name resolves to `dist/`, and a fresh clone has no build before Nx makes the project graph.

The plugin does not change `typecheck`. That target belongs to `@nx/js/typescript`, and each workspace adds its own dependencies to it, for example `^sdk`. See [ADR 0001](./docs/adr/0001-inferred-targets-not-copied-defaults.md).

### Signature

```ts
// @zukhruf/nx/format
export const createNodes: CreateNodes;
```

The plugin takes no options. The target names and the commands are the same in each of the 7 copies that this package replaces, so no option is necessary.

### What each target runs

| Target         | Command                          | Writes? | Cached | Inputs                                                                                                                                                                                                                    |
| -------------- | -------------------------------- | ------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`       | `prettier --write {projectRoot}` | yes     | no     | —                                                                                                                                                                                                                         |
| `format:check` | `prettier --check {projectRoot}` | no      | yes    | the files of the project; the root `.prettierignore` and `.editorconfig`; the config file that Prettier finds from the workspace root; `prettier` and each Prettier plugin that the config names (`externalDependencies`) |

- `format` writes. It runs only when you run it on purpose: `nx run <project>:format`. No target depends on it.
- `format:check` only reads. It fails when a file is not formatted.
- A project with no file that Prettier can format passes `format:check`. Prettier 3.9.9 passes a folder whose files are all ignored or of an unknown type. It stops with an error only for a folder with no file, and a project root always has a `project.json` or a `package.json`. Thus the command has no `--no-error-on-unmatched-pattern`.
- The plugin finds the config file with `resolveConfigFile` of Prettier, as the Prettier CLI does. It can be `.prettierrc`, `prettier.config.mjs` or the `prettier` key of the root `package.json`. That file is an input, so a change to it runs the check again. The Prettier CLI also reads `.editorconfig`, so that file is an input too. When Prettier finds no config file, no config file is an input.

To format only your own files, give their paths: `npx prettier --write <files>`. See [ADR 0002](./docs/adr/0002-a-check-never-writes.md).

### Override a project

A target in the `project.json` of a project replaces the inferred target. Nx applies the plugin first, then `targetDefaults`, then `project.json`. For example, the `infra` project of whatisgoingon formats OpenTofu files:

```json
{
  "targets": {
    "format": { "command": "tofu fmt -recursive" },
    "format:check": { "command": "tofu fmt -check -recursive" }
  }
}
```

### Leave fixtures out

The plugin gives targets only to the projects that Nx finds, by the rule and the matcher of Nx itself:

- Each folder with a `project.json` is a project.
- A folder with a `package.json` is a project only when the workspace globs of the package manager match its path, or when it has a `project.json` too. The globs are `workspaces` in the root `package.json`, `pnpm-workspace.yaml` and `lerna.json`, with their `!` negations.
- The workspace root is a project when it has a `project.json`, or its `package.json` has an `nx` key, and when the lint area makes it one for its root lint ([Lint the files that no project holds](#lint-the-files-that-no-project-holds)). Even then it gets no format targets: its check would be `prettier --check .`, which checks each project again.

Thus a fixture outside the workspace globs gets no targets, and you do not add it to `exclude`. The root files stay checked by the `Format` step of `@zukhruf/git-hooks` and by `npx prettier --check .` in CI.

A fixture inside the workspace globs is a project of Nx. Use the standard `exclude` of an Nx plugin entry to give it no format targets:

```json
{
  "plugins": [
    {
      "plugin": "@zukhruf/nx/format",
      "exclude": ["packages/connectors/manifest/src/fixtures/**"]
    }
  ]
}
```

context-compiler already does this for `@nx/eslint/plugin`. See [ADR 0003](./docs/adr/0003-which-roots-get-targets.md).

### Migrate a workspace

1. Add the plugin to `plugins` in `nx.json`.
2. Delete the `format` and `format:check` entries from `targetDefaults`.
3. Delete each opt-in: each `"format": {}` and each copied `format` or `format:check` target in a `project.json` or in `nx.targets` of a `package.json`. Keep a target only when it is an override.
4. Delete `"format"` from `lint.dependsOn` and from `typecheck.dependsOn`.
5. Add `"format:check"` to `typecheck.dependsOn`.

| Workspace        | Today                                                                                        | Opt-ins to delete                  |
| ---------------- | -------------------------------------------------------------------------------------------- | ---------------------------------- |
| zukhruf          | targetDefault `format` = `--write`; `lint` depends on `format`                               | 32 `"format": {}`                  |
| elt              | same as zukhruf                                                                              | 69                                 |
| context-compiler | same as zukhruf                                                                              | 27                                 |
| text2sql         | a full `format` target in each project; `typecheck` depends on `format`                      | 75                                 |
| factory          | targetDefaults `format` and `format:check`; `typecheck` depends on `lint` and `format:check` | 9 `nx.targets` in `package.json`   |
| whatisgoingon    | same as factory; `infra` overrides `format` with `tofu fmt`                                  | 3, and `infra` adds `format:check` |
| deepagents       | one stray `format` target in `packages/compaction`                                           | 1                                  |

### Who uses it

| Consumer         | How                                                 | Record                          |
| ---------------- | --------------------------------------------------- | ------------------------------- |
| zukhruf          | `nx.json` lists the plugin by path                  | #3306 (phase 2, first consumer) |
| elt              | `nx.json` lists `@zukhruf/nx/format`                | #3318                           |
| context-compiler | `nx.json` lists `@zukhruf/nx/format`                | #3319                           |
| factory          | `nx.json` lists `@zukhruf/nx/format`                | #3320                           |
| whatisgoingon    | `nx.json` lists `@zukhruf/nx/format`                | #3321                           |
| text2sql         | `nx.json` lists `@zukhruf/nx/format`                | #3322                           |
| deepagents       | `nx.json` lists `@zukhruf/nx/format`                | #3323                           |
| semantic-layer   | `nx.json` lists `@zukhruf/nx/format`                | #8758 (datahub)                 |
| offers-evals     | `nx.json` lists `@zukhruf/nx/format`                | offers-evals commit 7fd9864     |
| meddit           | `preset` writes `@zukhruf/nx/format` into `nx.json` | #4606                           |
| tokenshare       | `nx.json` lists `@zukhruf/nx/format`                | tokenshare 4b60742              |

The umbrella item is #3317.

## test

> Status: shipped (#3328).

Seven workspaces run their tests with `node --test` through Nx. Each one copies the `test` target, and the flags drifted. The `test` area is an Nx inference plugin. It gives the `test` target to each project that has `node:test` files. You list the plugin one time in `nx.json`. You do not copy the target, and you do not tag the project.

### Use the test area

You need Nx 24.0.6 or later. The peer range of `nx` and `@nx/devkit` becomes `>=24.0.6 <25`. See [Prerequisites of the test area](#prerequisites-of-the-test-area).

Add the plugin to `plugins` in `nx.json`. The options are optional. They apply to each project of the workspace:

```json
{
  "plugins": [
    "@zukhruf/nx/format",
    {
      "plugin": "@zukhruf/nx/test",
      "options": { "flags": [] }
    }
  ]
}
```

zukhruf builds this package, so it lists the plugin by path, as it does for `format`: `"./packages/nx/src/test/plugin.ts"`.

### Signature of the test area

```ts
// @zukhruf/nx/test
export const createNodes: CreateNodes<{
  timeout?: number;
  flags?: string[];
  bun?: boolean;
}>;
```

Unlike `format`, this plugin takes options. The repos use different flags, so each difference is a parameter:

| Option    | Default                                                   | Effect                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeout` | the `timeout` of [`test.json`](test.json), `300000` today | the value of `--test-timeout`, in milliseconds                                                                                                                                                                                                                                                                                                                                     |
| `flags`   | `[]`                                                      | more Node flags for each project of the workspace, for example `["--experimental-test-module-mocks"]`; never `--test-concurrency` or `--test-isolation=none` (see [The tests of a file run at the same time](#the-tests-of-a-file-run-at-the-same-time))                                                                                                                           |
| `bun`     | `false`                                                   | `true` also gives each project that gets `test` a `test-bun` target, which runs the same test files with `bun test` and needs `bun` on the PATH; a file after `--` narrows it as it narrows `test` ([Run one file or one test](#run-one-file-or-one-test)); `flags` does not reach it ([ADR 0038](./docs/adr/0038-the-option-bun-of-the-test-area-gives-each-project-test-bun.md)) |

`@zukhruf/nx/test.json` holds the defaults of this plugin: `timeout`, and `testFile`, `viteConfig` and `vitestConfig` as RegExp source strings. The plugin and the `react-app` generator import it, and `tests/no-own-test-timeout` of `@zukhruf/eslint` reads the three patterns from the `@zukhruf/nx` that `nx.json` names, so a change of a pattern reaches the rule. It is a public export (#8509): `@zukhruf/eslint` cannot import `@zukhruf/nx`, which depends on it.

### Which projects get the test target

The plugin finds the test files. It does not read tags or imports. A project root gets the `test` target when all of these are true:

- The root owns at least one test file: `*.test.ts`, `*.test.mts`, `*.test.cts`, `*.test.js` or `*.test.mjs`. A file belongs to its nearest project root.
- The root has no `vitest.config.*`.
- The root has no `vite.config.*` with a `test` key. `@nx/vitest` uses the same condition (`@nx/vitest/dist/src/plugins/plugin.js:132`).
- The root is not the workspace root `.`.
- The root owns no Claude Code mod. A test of a mod imports `claude-code/testing`, which only `claude plugin test` gives, so the [mod area](#mod) gives that project its `test` ([ADR 0036](./docs/adr/0036-a-claude-code-mod-project-gets-generate-typecheck-and-test-and-generate-asks-no-model.md)).

The project roots are the same as for `format` (see [ADR 0003](./docs/adr/0003-which-roots-get-targets.md)). The plugin adds `**/*.test.{ts,mts,cts,js,mjs}` and `**/{vite,vitest}.config.{js,ts,mjs,mts,cjs,cts}` to the files that it reads, and the plugin manifests `.claude-plugin/plugin.json` for the mod rule. Thus Nx runs the plugin again when a test file or a Vite config changes. The plugin loads Vite from the workspace only for a root with a `vite.config.*`. Nx does not give the plugin the paths in `.gitignore`, so the plugin does not see `dist`.

A project with Vitest files and `node:test` files gets no `test` target from this plugin. `@nx/vitest` gives it its target, as today.

The 2026-10-29 audit of the 7 repos measured the effect. The rule matches each `node:test` target in use. 11 targets that test nothing go: in context-compiler the connectors `call-history`, `contacts`, `messages`, `slack` and `teams`; in text2sql `backend/inputs`, `harness/runs`, `toolkit/dashboards`, `reports`, `rpc` and `threads`. In text2sql, `.agents` and `.claude` get a target, because they own test files. The `test:node` tag is not necessary. A repo can delete it. See [ADR 0004](./docs/adr/0004-node-test-target-from-test-files.md).

### What the test target runs

| Part        | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Command     | `node "<run.js>" --test --no-warnings --failed-first="<state>" --test-timeout=<timeout> <flags> --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml --selection="<glob>"… {args}`                                                                                                                                                                                                                                         |
| `cwd`       | `{projectRoot}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `outputs`   | `["{projectRoot}/test-results.xml", "{projectRoot}/test-cpu.jsonl"]`                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `cache`     | `true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `inputs`    | `["default", "!{projectRoot}/README.md", "!{projectRoot}/CONTEXT.md", "!{projectRoot}/CHANGELOG.md", "!{projectRoot}/docs/**", "^production", { "runtime": "node -p process.version+process.platform+process.arch" }, { "env": "DOCKER_CONTEXT" }, { "env": "DOCKER_HOST" }, { "env": "NODE_OPTIONS" }]` when the workspace defines `production`, else `"default", "^default"` in place of the files; in zukhruf also the files of the runner and of the workspace packages it needs at run time |
| `dependsOn` | `["^build"]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

- `--no-warnings`: 5 of the 7 repos use it.
- `--test-timeout`: the default is 300 s. `@zukhruf/testing` starts a shared database server the first time that a test calls `database()`, and it sets a time limit for each cold start: Postgres 60 s, MySQL and MariaDB 90 s, SQL Server 180 s. The test waits during the start, so its own time limit must be longer than that bound. 300 s covers the slowest server, SQL Server 180 s, and leaves 120 s for the work of the test and for the steps before the start that have no bound of their own: the pulls of images, and the leases, the reaper and the keeper of the process. The old default, 60 s, stopped a test before the readiness bound: on 2026-10-30 a MySQL test of text2sql and the SQL Server tests of deepagents stopped at 60 s. When `@zukhruf/testing` changes a readiness bound, change this default with it. A repo that wants a shorter limit sets the `timeout` option. One project sets `--test-timeout` in its `args`. No time limit is drift. See [ADR 0004](./docs/adr/0004-node-test-target-from-test-files.md).
- Two reporters: `spec` to the terminal and `junit` to `test-results.xml`. zukhruf, deepagents and text2sql use both.
- `test-cpu.jsonl`, opt-in: with `ZUKHRUF_TEST_CPU_REPORT` set, a run on Linux writes one JSON line per test file, `{"file", "cpu", "wall"}`, with the CPU seconds of the file's process and of every process that it waited for (`/proc/self/stat` utime, stime, cutime and cstime), and `wall`, the seconds of its process from start to exit less its wait for a permit, which hold the start-up and module loading that suite times leave out. Each pass starts the file empty. zukhruf's CI sets it, and its test planner (`tools/test-split`) weighs each project by it, because the git, npm and Nx processes that tests start take more CPU than the one permit of their file (ADR 0030). Without the variable, or off Linux, the run writes no file, so the output is missing and Nx keeps none. A repo that sets it adds `test-cpu.jsonl` to its `.gitignore`, as `init` does for `test-results.xml`, or the file enters the cache key.
- `^build`: a test imports the built output of the packages that the project depends on. factory, whatisgoingon and text2sql test from the source, so `^build` is sufficient for them. A repo whose tests also need the project's own `build` adds it (see [Prerequisites of the test area](#prerequisites-of-the-test-area)).
- Cached: the key is the files of the project less its documentation (its root `README.md`, `CONTEXT.md`, `CHANGELOG.md` and `docs/**`) and the `production` files of its dependencies, which leave out their documentation and their tests, the Node version, the platform, the CPU type the Docker engine (`DOCKER_CONTEXT`, `DOCKER_HOST`), and `NODE_OPTIONS`, which reaches every Node process of a run: write-test's `mutate.mjs` carries each mutant there, so a mutation run gets its own key and never replays the green run (#9848). Nx puts neither the platform nor the CPU type in a key, so without them a shared cache serves a macOS pass to a Linux run. The key relies on the ignore line `test-results.xml` that `init` writes, and on a `test-cpu.jsonl` line in a repo that sets `ZUKHRUF_TEST_CPU_REPORT`: Nx hashes no ignored file. A repo turns the cache off with `"cache": false` in `targetDefaults.test`, which comes after the plugin. These are not in the key: an engine that `docker context use` selects, a floating image tag that moves, and a test that reads the network, another variable or the clock. In a workspace that holds the runner as its own source, as zukhruf does, the key also holds the files of the runner and of the workspace packages that its package needs at run time, such as `@zukhruf/process` and `@zukhruf/async`, but not their test files, so an edit of the runner or of one of those packages runs every test target again (#7054). A repeat of a run, as for a flaky test, gives each run its own seed, `nx run <project>:test -- --test-random-seed=<n>`: Nx hashes the arguments, so each seed runs once and the same seed replays; the order of the tests changes with it. In a workspace that defines no `production`, the key is all the files of the project and of its dependencies (`^default`), because `^production` stops Nx when no project defines it; `init` and the `exclude-documentation-from-production` migration write it. No test of a repo that uses this package reads those documentation files (#7104); a `README.md` deeper in a project stays in the key, as a test can read it as a fixture. See [ADR 0023](./docs/adr/0023-the-test-target-is-cached-keyed-by-node-platform-cpu-and-docker-engine.md).

The base command has no `--test-force-exit` and no `--experimental-test-module-mocks`. A test process of `@zukhruf/testing` exits by itself after its tests, also one with Docker tests. A test file whose process a handle keeps alive 10 s after its last test fails with the names of its open handles (`process.getActiveResourcesInfo()`), and its process ends, so it gives back its permit of the machine ([ADR 0030](./docs/adr/0030-a-test-file-runs-on-a-permit-of-the-machine-that-its-run-lends-it.md), #7597). Only deepagents and the text2sql electron app use module mocks. A repo adds these flags with the `flags` option. One project adds them in its own `args` (see [Override the test target of a project](#override-the-test-target-of-a-project)).

The test selection is a list of globs:

- one glob for each top-level folder that has test files, for example `"src/**/*.test.ts" "eval/**/*.test.ts"`,
- one glob with no `**` for the test files directly in the project root, for example `"*.test.ts"`, only when such files exist.

Thus a file outside these globs does not run, for example a build output or a `test/helpers/*` file with no test file next to it. Node's own default pattern, `**/{test,test/**/*,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}`, matches too much: `dist/spec/test/*`, `test/helpers/*` and `*.e2e.test.ts`.

### The tests of a file run at the same time

The tests of each file run at the same time, at most `os.availableParallelism()` of a suite at once. A test file needs no `{ concurrency: true }`, and it cannot ask for less. Unbounded, a file of the pool with ~140 tests never ended on 4 CPUs (#6828). The files of a run start as Node's default allows, `os.availableParallelism() - 1` at once, and the process of each file then waits for a permit of the machine before its tests load: at most `os.availableParallelism()` test files run at once across every run of the machine, the runs that Nx starts side by side and the runs of other terminals alike ([ADR 0030](./docs/adr/0030-a-test-file-runs-on-a-permit-of-the-machine-that-its-run-lends-it.md)). Each run limits only itself, and Nx runs several runs: on 2026-12-01 every file at once crashed a 14-core Mac (a watchdog reset) and starved CI's 4-CPU runners. The wait ends before the file declares a test, so no test timer counts it. A process that a test starts, such as a nested run, works on the permit of its test file. `run.js` passes:

- `--import=<concurrent-tests.js>`. Node passes the preload on to the process of each test file. It gives each importer of `node:test`, ES module or `require()`, a `node:test` that declares the top-level tests of each synchronous batch inside one suite with a concurrency of `os.availableParallelism()`, and gives the same number to each `describe` or `test` whose options say `concurrency: true`. The tests and suites inside a `describe` inherit it. Node's root test of a file takes no concurrency option, and no CLI flag reaches it.

The plugin refuses `--test-concurrency` and `--test-isolation=none` in `flags`, so the project graph fails:

```text
The flags option of @zukhruf/nx/test holds --test-concurrency=1: the runner owns how many test files start at once (Node's default in each run, and at most os.availableParallelism() test files at once on the machine, ADR 0030), and the tests of a file run at the same time (ADR 0026, #6729), so a flag that limits the files or shares one process between them is refused. Fix the shared state that needs it instead.
```

A test that fails only beside its siblings shares state with them: give each test its own state (#6308).

What changes in the reports:

- The parent suite has a blank name, so `--test-name-pattern` selects the same tests. The spec report shows one more suite per batch, and the summary counts it in `suites`.
- The JUnit `classname` gains a blank level: `" "` for a top-level test, `" .group"` inside `group`. The `file` attribute and the `test at <file>:<line>:<column>` line still name the test file.
- A snapshot key gains the blank parent as a prefix.
- A per-test timeout also counts the time that a test waits for CPU-bound siblings.
- A top-level `await` splits a file into batches that run one after the other.
- With `--test-only`, a top-level `expectFailure` test that the filter drops fails the run: Node fails a suite whose `expectFailure` test `--test-only` filters out (v26.13.1).

See [ADR 0026](./docs/adr/0026-the-test-runner-starts-every-file-at-once-and-runs-the-tests-of-a-file-at-the-same-time.md).

### Run one file or one test

`<run.js>` is `dist/test/scripts/run.js` of this package, written relative to the project root. It starts `node` with `--import` (see [The tests of a file run at the same time](#the-tests-of-a-file-run-at-the-same-time)), then the words of the command, the files last. Each `--selection="<glob>"` is a glob of the test selection (see above).

Put the test files after `--` to run only them, as with `@nx/jest` and `@nx/vite`. A word that does not start with `-` and ends with `.test.{ts,mts,cts,js,mjs}` names test files, and a glob does too. Then the selection goes:

```sh
nx run mutex:test -- src/lock-stores/single-process.test.ts
nx run mutex:test -- "src/lock-stores/**/*.test.ts"
```

`--args` does the same: `nx run mutex:test --args="src/lock-stores/single-process.test.ts"`.

A Node flag keeps the selection. Use it to run the tests with a name:

```sh
nx run mutex:test --test-name-pattern=login
```

A flag can come before or after the files. `run.js` puts the files after all the other words, because Node reads a flag after a file as one more file pattern. When another pattern matches a file, Node ignores that flag and exits with code 0: `node --test src/login.test.ts --test-name-pattern=login` runs every test in `src/login.test.ts`. The other words keep their order, so a value in its own word stays after its flag. Thus `nx run mutex:test -- src/login.test.ts --test-name-pattern=login` and `nx run mutex:test -- --test-name-pattern login src/login.test.ts` run the tests named `login` in `src/login.test.ts`. When the run names no files, `run.js` puts the selection after all the words.

The selection is in the command, not in `args`, because `--args` replaces `args`. Then `--args=--test-name-pattern=login` would leave Node with no file, and Node's own default pattern would run `test/helpers/*` too.

A glob that matches no file gives exit code 0. Thus a wrong narrowing passes with no test.

`test-bun` follows the same rule: `nx run mutex:test-bun -- src/login.test.ts` runs only that file, and a flag of `bun test` keeps the selection. In both targets, write a flag value that ends as a test file with `=`, as in `--test-name-pattern=login.test.ts`: as a word of its own it names a file. `bun test` takes no glob, so there a glob that the shell did not expand stops with exit code 1 ([ADR 0041](./docs/adr/0041-a-named-test-file-narrows-test-bun-through-a-runner-that-node-starts.md)).

### Run the tests that failed first

After a red run, the next run of the target starts with the tests that did not pass, then runs every other test (#9098). The state only orders, as Jest, Vitest and pytest `--ff` do: every selected test runs in each run, so the exit code, the last spec summary and `test-results.xml` hold the result of each test. A test that still fails runs in both parts.

```sh
nx run mutex:test   # red
nx run mutex:test   # the failed tests run first and fail again, then every other test runs: red
nx run mutex:test   # they pass: every other test runs next, each once
nx run mutex:test   # the last run was green: one run of every test
```

The target gives `run.js` the word `--failed-first="<state>"`. The state is `{workspaceRoot}/node_modules/.cache/@zukhruf/nx/test/<project root>/failed-first.json`, one for each project, outside every project, so it is no input of a test target and no file of a commit. It holds the tests that passed in the last red run. A green run deletes it.

`run.js` uses Node's own `--test-rerun-failures` in two runs:

1. The first run gets a copy of the state, so it runs only the tests that did not pass. Its spec output lists every other test as passed on attempt 0: those have not run yet.
2. Whether the first run passes or fails, the second run gets a state of only the tests, not the suites, that passed in the first run, so it runs every other test. Node skips every test of a suite that passed, so a state with a suite in it would skip a broken test beside a fixed one.

A run with a state prints two spec summaries; the second one counts each test of the run once, by its result in this run. The run fails when either part fails, also when a test fails first and passes in the second part. The JUnit report of the second run replaces the first one's, so `test-results.xml` is whole. A Ctrl-C (SIGINT), SIGTERM or SIGHUP during the first part ends the run there. A state that is not one Node wrote counts as no state. A run with `--test-randomize` or `--test-random-seed` is one run of every test, because Node refuses a random order beside a rerun state, and the state waits for the next run. Two runs of one project at the same time use copies of their own, so they change only the order of each other.

`run.js` refuses `--test-rerun-failures` from you, and exits with code 2. Alone, Node keys a test by its file, line and column, so a test that you edit or move can take the pass of another test, and the run passes without running it.

See [ADR 0027](./docs/adr/0027-the-test-runner-runs-the-tests-that-failed-in-the-last-run-first-then-every-other-test.md).

### Docker tests

A Docker test needs nothing of the plugin: no tag, no global setup and no `--test-force-exit`. Its project gets the same `test` target as each other project, cached with the Docker engine in its key (see [What the test target runs](#what-the-test-target-runs) and [ADR 0023](./docs/adr/0023-the-test-target-is-cached-keyed-by-node-platform-cpu-and-docker-engine.md)). What a test process creates with `@zukhruf/testing` goes when the process ends, also when it is killed, and the process exits by itself after its tests (see [What goes when a test process ends](../testing/README.md#what-goes-when-a-test-process-ends)). Until #7229 the plugin gave a project with the tag `test:docker` the global setup of `@zukhruf/testing` and `--test-force-exit`; the migration `remove-docker-global-setup` removes the tag and a `src/testing/docker-global-setup.ts` that only re-exports that setup.

The plugin does not select the Docker engine. It never sets or deletes `DOCKER_CONTEXT` or `DOCKER_HOST`, and it never calls the Docker CLI. The user, CI or the repo selects the engine. See [ADR 0005](./docs/adr/0005-docker-tests-get-the-global-setup.md).

On an SSH engine too, the runner owns how many test files start at once (ADR 0030): the plugin refuses `--test-concurrency=1` in `flags` (ADR 0026).

A repo that wants a default engine for its Docker tests writes it in a task `.env` file of each Docker project, for example `.env.test` with `DOCKER_CONTEXT=limerence-dokploy` (deepagents, #3388). Nx loads the file for the `test` target, and a variable that the environment already sets wins (`nx/dist/src/tasks-runner/task-env.js:35-36`, `:177`). An empty value does not win: `dotenv-expand` 12.0.3 replaces it with the value of the file (`dotenv-expand/lib/main.js:79`). Thus CI sets `DOCKER_CONTEXT=default`, not an empty value. When `DOCKER_HOST` is set, it still selects the engine, in the Docker CLI and in `@zukhruf/docker`.

### Override the test target of a project

Nx applies the plugin first, then `targetDefaults`, then `project.json` and `package.json`. A later source wins.

A flag for each project of the workspace goes into the `flags` option. A flag for one project goes into the `args` of that project, before its own selection. `args` comes after the command, and a flag must come before a glob. For example, the text2sql backends have a time limit of 120 s:

```json
{
  "targets": {
    "test": {
      "options": { "args": "--test-timeout=120000 \"src/**/*.test.ts\"" }
    }
  }
}
```

Node uses the last `--test-timeout`, so the value in `args` wins. A probe on Node 26.10.0 showed this on 2026-10-29: `--test-timeout=50 --test-timeout=60000` passed a test of 300 ms, and the reverse order failed it.

text2sql leaves the integration tests out of `test` in the same way: `"args": "\"src/**/!(*.integration).test.ts\""`. Other flags for one project: a time limit of 10 s, `--experimental-test-module-mocks`, `--test-force-exit`, `--env-file`.

Do not override the `command`. A command in a project file is a new copy of the target.

These rules stay in their repo, because they are of a different kind:

- the script of deepagents that selects the Docker context,
- the tests of elt and context-compiler that run from the workspace root,
- the list of e2e files of the context-compiler desktop app.

A `scripts.test` in a `package.json` replaces the inferred target. Nx runs it with `nx:run-script`. The 4 demo projects of deepagents keep their scripts.

### Prerequisites of the test area

- Nx 24.0.6 or later. In Nx 23.2.1, a target default with its own `command` replaces the command of a plugin (`nx/dist/src/project-graph/utils/project-configuration/target-defaults.js:201-229`). Nx 23.1.0 does not do this. text2sql uses 23.1.0 today.
- Delete the `command` of `targetDefaults.test` in `nx.json`. If you keep it, it replaces the command of the plugin.
- Write each extra dependency with `"..."`, so that `^build` stays. For example, factory writes `["...", "^sdk"]`.
- If the tests of a project use its own built output, add `build`: `targetDefaults.test.dependsOn: ["...", "build"]`. zukhruf, deepagents, elt and context-compiler need this. For example, the tests of `@zukhruf/nx` resolve `@zukhruf/nx/format` to `dist`. Nx skips a dependency on a target that the project does not have, so this is safe for a project with no `build`.

### Migrate a workspace to the test area

1. Update `nx` and `@nx/devkit` to 24.0.6 or later.
2. Add `@zukhruf/nx/test` to `plugins` in `nx.json`. Set `timeout` and `flags` if the repo needs other values.
3. Delete the `command` of `targetDefaults.test`, and its tag filters. Write each extra dependency with `"..."`.
4. Delete each `test` target in a `project.json` or `package.json` that the plugin now gives. Move the flags of one project into its `args`.
5. Delete the `test:node` and `test:docker` tags, and each file that a test target passed to `--test-global-setup`.
6. Compare `nx show projects --withTarget test` before and after. The differences must be the ones in the table.

| Workspace        | Today                                                                                                                                             | Changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| zukhruf          | `targetDefaults.test` with filters `tag:test:node` and `tag:test:docker`; `dependsOn` `["build", "^build"]`; `--test-force-exit` for each project | 30 tagged projects; `dependsOn` `["...", "build"]`; no `flags`; from 2026-11-19 only the `test:docker` projects (mutex, testing) force-exit and keep their own global setup; since c187492e (#7229) no project has the tag, a global setup or `--test-force-exit`, as each suite exits by itself; from 03ae010f to 7da1ff6f, `targetDefaults.test` set `cache: true` and the inputs `["default", "^default", { "runtime": "node --version" }]`, and from 03315e21 also `{ "env": "DOCKER_CONTEXT" }` and `{ "env": "DOCKER_HOST" }`; since 7da1ff6f the plugin gives the cache and the inputs, with the platform and the CPU type (ADR 0023) |
| factory          | 2 targets: `api` with Docker arguments; `foundation` with its tests in `tests/`                                                                   | delete `apps/factory/api/src/testing/docker-global-setup.ts`; `dependsOn` `["...", "^sdk"]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| whatisgoingon    | 1 target                                                                                                                                          | 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| deepagents       | 11 tagged projects, 3 Docker projects, 4 demo scripts                                                                                             | delete `tools/src/docker-global-setup.ts`; `dependsOn` `["...", "build"]`; module mocks in `flags` or in the `args` of a project; the 4 demo scripts and the Docker context script stay                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| elt              | 55 commands in the projects, 8 with the global setup                                                                                              | delete `docker-global-setup.ts`; `dependsOn` `["...", "build"]`; no override, because no test file reads a path from the working directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| context-compiler | 17 targets; the `plugin` project has a no-op `test` that depends on `server:test`                                                                 | 5 connector targets that test nothing go; `dependsOn` `["...", "build"]`; the desktop e2e files stay as an override; if `plugin` owns no test file, the plugin gives it nothing and its own `test` in `project.json` stays; the test target runs in the project root, so 9 test files of `cli`, `desktop` and `server` find the workspace root from `import.meta.dirname`                                                                                                                                                                                                                                                                    |
| text2sql         | about 24 commands in the projects, and 13 projects on the shared default; Nx 23.1.0                                                               | update Nx; delete `packages/adapters/src/testing/docker-global-setup.ts` and `apps/desktop/backend/src/testing/docker-global-setup.ts`; 6 targets that test nothing go; `.agents` and `.claude` get a target; the backends set `--test-timeout=120000` in `args`; the daemon keeps `["image"]` or uses `"..."`                                                                                                                                                                                                                                                                                                                               |

### Who uses the test area

| Consumer         | How                                               | Record                      |
| ---------------- | ------------------------------------------------- | --------------------------- |
| zukhruf          | `nx.json` lists the plugin by path                | #3328                       |
| factory          | `nx.json` lists `@zukhruf/nx/test`                | #3363                       |
| whatisgoingon    | `nx.json` lists `@zukhruf/nx/test`                | #3364                       |
| deepagents       | `nx.json` lists `@zukhruf/nx/test`                | #3365                       |
| elt              | `nx.json` lists `@zukhruf/nx/test`                | #3366                       |
| context-compiler | `nx.json` lists `@zukhruf/nx/test`                | #3367                       |
| text2sql         | `nx.json` lists `@zukhruf/nx/test`                | #3368                       |
| semantic-layer   | `nx.json` lists `@zukhruf/nx/test`                | #8758 (datahub)             |
| offers-evals     | `nx.json` lists `@zukhruf/nx/test`                | offers-evals commit 7fd9864 |
| meddit           | `preset` writes `@zukhruf/nx/test` into `nx.json` | #4606                       |
| tokenshare       | `nx.json` lists `@zukhruf/nx/test`                | tokenshare 4b60742          |

The umbrella item is #3328.

## lint

Nx caches the `lint` target. A cached result is correct only when each file and each package that ESLint loads is an input. Seven workspaces write the packages by hand in `targetDefaults.lint.inputs`, and the lists drift: 5 to 15 packages. When a package is not in the list, an update of that package does not change the hash. Nx then replays a cached pass, and the new rules do not run.

The `lint` area is an Nx inference plugin. It adds inputs to the `lint` target that `@nx/eslint/plugin` gives, and it does not change that command. It makes one `lint` target itself: on the workspace root, for the files that no other project holds (see [Lint the files that no project holds](#lint-the-files-that-no-project-holds)). It reads the packages from `@zukhruf/eslint` and the test defaults of `@zukhruf/nx` (`test.json`), so no workspace writes a list. It also gives each linted project a `lint:overrides` target, which fails when an ESLint config makes a rule of `@zukhruf/eslint` weaker than its preset, and `lint` depends on it (see [The lint:overrides target](#the-lintoverrides-target)).

### Use the lint area

You need Nx 24.0.6 or later, `@nx/eslint` and `@zukhruf/eslint`. Add the plugin to `plugins` in `nx.json`, after `@nx/eslint/plugin`:

```json
{
  "plugins": [
    { "plugin": "@nx/eslint/plugin", "options": { "targetName": "lint" } },
    "@zukhruf/nx/lint"
  ]
}
```

The order is necessary. Nx merges the plugins in the order of the list, and a later plugin wins. The plugin writes `"..."` first in its `inputs`, so the inputs of `@nx/eslint/plugin` stay. If the plugin comes first, `@nx/eslint/plugin` replaces its inputs, and no run reports it. Thus the plugin stops with an error when an `@nx/eslint/plugin` entry is not before it in `plugins`. A workspace can have more than one `@nx/eslint/plugin` entry, for example with `include` and `exclude`. Then the plugin must come after each of them.

The plugin finds its own entry in `plugins` as Nx finds a plugin: it resolves each entry from the workspace root with `require.resolve` (`nx/dist/src/project-graph/plugins/in-process-loader.js:42,51`). An entry that resolves to the file of the plugin is its own entry.

zukhruf builds this package, so it lists the plugin by path, as it does for `format` and `test`: `"./packages/nx/src/lint/plugin.ts"`. A workspace that builds this package must list it by path. Nx resolves a package of the workspace by name with the `customConditions` of the root tsconfig (`nx/dist/src/project-graph/plugins/resolve-plugin.js:37-41,87-95`), and `require.resolve` does not. Then the two paths are different, and the plugin stops with the order error.

### Signature of the lint area

```ts
// @zukhruf/nx/lint
export const createNodes: CreateNodes;
```

The plugin takes no options. A workspace adds its own lint packages in `targetDefaults` (see [Add a lint package of the workspace](#add-a-lint-package-of-the-workspace)).

The name of the target is the `targetName` of each `@nx/eslint/plugin` entry. An entry with no `targetName` gives `lint`, as `@nx/eslint/plugin` does (`@nx/eslint/dist/src/plugins/plugin.js:405`).

### What the lint area adds

`@nx/eslint/plugin` already gives these inputs to `lint` (`@nx/eslint/dist/src/plugins/plugin.js:284-297`):

- `default` and `^default`,
- the root ESLint config and the ESLint config of the project,
- the `.eslintignore` of the project, when it exists,
- the tsconfig files outside the project root that the tsconfig of the project extends,
- `{workspaceRoot}/tools/eslint-rules/**/*`,
- `externalDependencies` on `eslint`.

The plugin keeps them, and it adds the packages of `@zukhruf/eslint` and the `test.json` of `@zukhruf/nx`, which `tests/no-own-test-timeout` reads. For `test.json` it adds `{ "externalDependencies": ["@zukhruf/nx"] }` when `@zukhruf/nx` is installed, and `{workspaceRoot}/packages/nx/test.json` when the workspace holds `@zukhruf/nx` as source (zukhruf). It finds `@zukhruf/eslint` from the workspace root, in one of two forms:

| Form of `@zukhruf/eslint`                                           | Inputs that the plugin adds                                                                                                                                               |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| an installed package in `node_modules` (each workspace but zukhruf) | `{ "externalDependencies": ["@zukhruf/eslint"] }`                                                                                                                         |
| a package of the workspace (zukhruf)                                | the files of its `src` folder and of the `src` folder of each package of the workspace that it loads, and `externalDependencies` on each installed package that they name |

One entry is sufficient for an installed package. Nx makes a node for each package of the lockfile, with an edge for each name in `dependencies`, `peerDependencies` and `optionalDependencies` (`nx/dist/src/plugins/js/lock-file/npm-parser.js:155-170`). An input on `@zukhruf/eslint` hashes all the packages that these edges reach. Thus the hash includes each peer of `@zukhruf/eslint`, each dependency, and the packages that they load in turn. A peer that is not installed has no node, so it is not an input, and it gives no error. The hash of a package is its `integrity` in the lockfile, or its version (`npm-parser.js:103`).

A package of the workspace has no node in the lockfile. An `externalDependencies` entry with no node stops the run with an error: `The externalDependency '<name>' for '<project>:lint' could not be found`. Thus, for zukhruf, the plugin reads the names in the `dependencies`, `peerDependencies` and `optionalDependencies` of the `package.json` of `@zukhruf/eslint`, and finds the folder of each name as Node finds it. A name whose real folder is in `node_modules` is an installed package: it goes into `externalDependencies`. A name whose real folder is in the workspace, such as `@zukhruf/evals`, is a package of the workspace: it has no node either, so the plugin adds the files of its `src` folder and reads its `package.json` in the same way, until each package of the workspace is read once. A name that no folder holds stays in `externalDependencies`, and Nx stops with its own error, which names it. A name whose folder is outside the workspace and outside `node_modules` stops the plugin, as it does for `@zukhruf/eslint`.

The plugin stops with an error in these cases. It does not give `lint` without the inputs:

- An `@nx/eslint/plugin` entry is not before the plugin in `plugins`, or `plugins` has no `@nx/eslint/plugin` entry.
- `@zukhruf/eslint` does not resolve from the workspace root.
- `@zukhruf/eslint`, or a package that a workspace `@zukhruf/eslint` loads, resolves to a folder outside the workspace and outside `node_modules`, for example after `npm link`. Nx has no node in the lockfile for such a package, so no input can hash it.

The plugin gives inputs only to a project root (see [ADR 0003](./docs/adr/0003-which-roots-get-targets.md)) that `@nx/eslint/plugin` lints. A project with no `lint` from `@nx/eslint/plugin` gets no `lint` and no `lint:overrides`. The workspace root is the one exception (see [Lint the files that no project holds](#lint-the-files-that-no-project-holds)).

A probe on Nx 23.2.1 (2026-10-30) showed this:

| Order of `plugins`                    | `inputs` of the plugin                   | `lint` of the project                                                           |
| ------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------- |
| `@nx/eslint/plugin`, then this plugin | `["...", { externalDependencies }]`      | `eslint .` with the inputs of `@nx/eslint/plugin` and the new inputs            |
| `@nx/eslint/plugin`, then this plugin | `[{ externalDependencies }]`, no `"..."` | `eslint .` with only the new inputs                                             |
| this plugin, then `@nx/eslint/plugin` | with or without `"..."`                  | `eslint .` with only the inputs of `@nx/eslint/plugin`; the new inputs are lost |

In the same probe, `@zukhruf/eslint` had the peer `typescript-eslint`. A change of the version of `typescript-eslint` in the lockfile gave a new hash, and `lint` ran again. A change of the `integrity` of `globals`, a dependency of `@zukhruf/eslint`, did the same. Without the input, the same change gave a cached pass. See [ADR 0006](./docs/adr/0006-lint-inputs-from-the-eslint-package.md).

### The lint:overrides target

A project config can switch off a rule of `@zukhruf/eslint`, and `eslint .` then passes. `lint:overrides` catches that. It runs `zukhruf-eslint-overrides`, the bin of `@zukhruf/eslint`, in the project root, and `lint` depends on it. So `nx run <project>:lint` fails when a config makes a rule weaker than the preset, for example `'off'` where the preset says `'error'`, and prints one line for each such rule, with the config and its block. A block named `generated/…` is code that a tool writes: its line starts with `generated:`, and it does not fail the target. See [ADR 0021 of `@zukhruf/eslint`](../eslint/docs/adr/0021-a-host-config-cannot-weaken-a-preset-rule.md).

| Form of `@zukhruf/eslint`  | Command of `lint:overrides`                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| an installed package       | `zukhruf-eslint-overrides --project {projectName}`                                                  |
| a package of the workspace | `node --conditions=@zukhruf/source <path>/src/overrides/cli.ts --project {projectName}`, its source |

`--project` makes the bin check only the files of that project. Without it, the bin checks each project at or under its folder, so a root project would repeat the findings of the projects under it, with a cache key that leaves out their files.

Nx caches it, and it has no outputs. Its inputs are the inputs of `lint`: those of `@nx/eslint/plugin` and of this plugin, then the `targetDefaults` of the lint target. Nx matches `targetDefaults` by the name of a target, so `targetDefaults.lint` never reaches `lint:overrides` on its own. The plugin resolves them with Nx's `readTargetDefaultsForTarget` (for the target's name, its executor and `@nx/eslint/plugin`) and merges them as Nx does, with `mergeTargetConfigurations`. A `targetDefaults` entry with a `projects` filter and the inputs of a project's own `project.json` do not reach `lint:overrides`: a plugin does not see them.

The plugin cannot read the targets of `@nx/eslint/plugin`. A `lint` with `dependsOn` and no command becomes an `nx:noop` target on a project that `@nx/eslint/plugin` does not lint (`nx/dist/src/project-graph/utils/project-configuration/target-normalization.js:169-181`). So the plugin runs the `createNodes` of `@nx/eslint/plugin` itself, with the options of each `@nx/eslint/plugin` entry, on the files that Nx gives that entry after its `include` and `exclude`. It gives `lint:overrides` only to the projects that get the entry's target. The entry stays in `nx.json`, and `@nx/eslint` is no new peer (see [ADR 0006](./docs/adr/0006-lint-inputs-from-the-eslint-package.md)).

### Lint the files that no project holds

Nx gives a file to the deepest project root above it. The root docs (`docs/`, `README.md`), `.github/**` and the root manifests (`package.json`, `package-lock.json`, `nx.json`) belong to no project, and `@nx/eslint/plugin` gives the workspace root no `lint` unless it has a `src` or `lib` folder (`@nx/eslint/dist/src/plugins/plugin.js:323`). So the plugin makes the workspace root a project when the root has a flat ESLint config (`eslint.config.js`, `.mjs`, `.cjs`, `.ts`, `.mts` or `.cts`). Nx names it from the `name` of the root `package.json`: `zukhruf` in zukhruf.

The root gets one target for each `targetName` of the `@nx/eslint/plugin` entries, `lint` by default:

| Key         | Value                                                                                                                                                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`   | `eslint .` with one `--ignore-pattern` for each line of the root `.gitignore` and `.nxignore`, as `includeIgnoreFile` of `@eslint/config-helpers` reads it, then one `--ignore-pattern=<root>/` for each other project root, a root inside another root too |
| `cwd`       | `.`                                                                                                                                                                                                                                                         |
| `cache`     | `true`, with no outputs                                                                                                                                                                                                                                     |
| `inputs`    | `default`, the packages of `@zukhruf/eslint`, the `test.json` of `@zukhruf/nx`, each root flat config, and `eslint`                                                                                                                                         |
| `dependsOn` | none: the root gets no `lint:overrides`, because its bin would check every project under the root again                                                                                                                                                     |

Thus `nx affected -t lint` lints a change to a root doc or a workflow, and `nx run <root name>:lint` lints all of them.

The name of the root project must differ from the name of each other project. Nx stops with `multiple projects named` when both names come from `package.json` files, and it drops the other project with no error when that name comes from a `project.json`. Rename a root `package.json` whose `name` is the name of a project, for example to `@<name>/source`. A `targetDefaults.lint.options.command` replaces the root command too, because `targetDefaults` comes after the plugins. See [ADR 0035](./docs/adr/0035-the-workspace-root-is-a-project-that-lints-the-files-no-other-project-holds.md).

### Add a lint package of the workspace

Some configs load a package that is not in the edges of `@zukhruf/eslint`. Add it in `targetDefaults` with `"..."` first:

```json
{
  "targetDefaults": {
    "lint": {
      "inputs": [
        "...",
        {
          "externalDependencies": ["eslint-plugin-no-barrel-files"]
        }
      ]
    }
  }
}
```

`targetDefaults` comes after the plugins. Without `"..."`, its `inputs` replace the inputs of both plugins. A probe on Nx 23.2.1 (2026-10-30) showed both results.

The package above is an example from the audit: 3 project configs of text2sql load `eslint-plugin-no-barrel-files`.

`@zukhruf/eslint` has the plugins of `@zukhruf/eslint/react` as dependencies. Thus they are lockfile edges of `@zukhruf/eslint`, and the plugin hashes them. Do not add them in `targetDefaults`. Import `@zukhruf/eslint/react` in each React project config. Do not use `nx.configs['flat/react']`: `@nx/eslint-plugin` does not declare the packages that it loads (`@nx/eslint-plugin/dist/src/flat-configs/react-base.js:4` and `react-jsx.js:4-6`), so they are not lockfile edges.

A local file that the root ESLint config imports is also an input of the workspace, for example `{workspaceRoot}/island.eslint.config.mjs`. Add it in the same way.

### Prerequisites of the lint area

- Nx 24.0.6 or later. The peer range of the package is `>=24.0.6 <25`.
- `@zukhruf/eslint` 0.8.562 or later in the workspace. `lint:overrides` runs its bin `zukhruf-eslint-overrides`, which an older release does not have.
- Delete the hand list in `targetDefaults.lint.inputs`. `targetDefaults` comes after the plugins, so a list without `"..."` replaces the inputs of the plugin.
- Keep the other keys of `targetDefaults.lint`, for example the `options.command`, `env` and `parallelism` of deepagents.
- `targetDefaults.lint` must not have `dependsOn` or a top-level `command`. Nx deletes the `lint` of the plugin on a project with no ESLint only when the target has no `executor`, no `command` and no `dependsOn` (`nx/dist/src/project-graph/utils/project-configuration/target-normalization.js:202-214`). With `dependsOn`, each project with no ESLint gets an `nx:noop` `lint` that runs the dependencies. With a top-level `command`, each such project gets a `lint` that runs the command. `options.command` is safe: Nx does not read it as a top-level `command` (`target-merging.js:15-33`).
- A `lint` target in a `project.json` with its own `executor` or `command` replaces the inputs of both plugins (`target-merging.js:443-457`). Delete such a target, or write its `inputs` with `"..."`.
- A project with no ESLint config gets no `lint` from `@nx/eslint/plugin`. If its `project.json` has its own `lint`, `"..."` keeps nothing, and the plugin inputs do not reach it. Such a target writes all its inputs: `default`, `^default`, the root ESLint config and `{ "externalDependencies": ["@zukhruf/eslint"] }`. text2sql's `apps/desktop/electron` is an example (#3389). An uncached target does not need them.

### Migrate a workspace to the lint area

1. Update `@zukhruf/nx` and `@zukhruf/eslint` to the latest release. An older `@zukhruf/eslint` does not declare the 3 plugins of `@zukhruf/eslint/react`, so its lockfile node has no edge to them. A probe on factory (Nx 24.0.1, 2026-10-30) showed this for the React plugins of that time: with `@zukhruf/eslint` 0.3.44, they were not in `external`.
2. Add `@zukhruf/nx/lint` to `plugins`, after `@nx/eslint/plugin`.
3. Delete `targetDefaults.lint.inputs`, and delete `targetDefaults.lint.dependsOn` and a top-level `targetDefaults.lint.command` (see [Prerequisites of the lint area](#prerequisites-of-the-lint-area)).
4. In each React project config, import `@zukhruf/eslint/react` instead of `nx.configs['flat/react']`.
5. If the configs load a package that is not in the edges of `@zukhruf/eslint`, add `["...", { "externalDependencies": [...] }]` (see [Add a lint package of the workspace](#add-a-lint-package-of-the-workspace)).
6. Compare `nx show target inputs <project>:lint --json` before and after, for one project of each kind. Each package of the old list must be in `external`.

| Workspace        | Packages in the hand list today | After the migration                                                                                                                                                                                                   |
| ---------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| zukhruf          | 13, and `packages/eslint/src`   | no list; `@zukhruf/eslint` is a package of the workspace                                                                                                                                                              |
| factory          | 14                              | the 5 React project configs import `@zukhruf/eslint/react`, not `nx.configs['flat/react']`; `tools/eslint-rules` goes from the list, because `@nx/eslint/plugin` gives it                                             |
| whatisgoingon    | 15                              | the same as factory, with 2 React project configs                                                                                                                                                                     |
| deepagents       | 9                               | the 4 React project configs import `@zukhruf/eslint/react`; `tsconfig.base.json` goes when the tsconfig chain gives it; `options.command`, `env` and `parallelism` stay                                               |
| text2sql         | 7                               | the 21 React project configs import `@zukhruf/eslint/react`; `eslint-plugin-no-barrel-files` (3 project configs load it) goes in `targetDefaults` with `"..."`; Nx updates from 23.1.0 first; `options.command` stays |
| elt              | 7                               | no project config; the root config gives `@zukhruf/eslint/react` to `apps/web`                                                                                                                                        |
| context-compiler | 5                               | no project config; the root config gives `@zukhruf/eslint/react` to `apps/desktop/src/renderer`; that project lists `eslint-node-test` and `eslint-plugin-regexp` in the `externalDependencies` of its lint inputs    |

The lockfile measured the edges on 2026-10-30. For factory, whatisgoingon, deepagents and text2sql, each package of the hand list is in the edges of `@zukhruf/eslint`, except the React plugins. They are dependencies of `@zukhruf/eslint` now (#3751), so they are edges in each workspace, and no workspace declares them.

### Who uses the lint area

| Consumer         | How                                               | Record                      |
| ---------------- | ------------------------------------------------- | --------------------------- |
| zukhruf          | `nx.json` lists the plugin by path                | #3335                       |
| factory          | `nx.json` lists `@zukhruf/nx/lint`                | #3386                       |
| whatisgoingon    | `nx.json` lists `@zukhruf/nx/lint`                | #3387                       |
| deepagents       | `nx.json` lists `@zukhruf/nx/lint`                | #3388                       |
| text2sql         | `nx.json` lists `@zukhruf/nx/lint`                | #3389                       |
| elt              | `nx.json` lists `@zukhruf/nx/lint`                | #3390                       |
| context-compiler | `nx.json` lists `@zukhruf/nx/lint`                | #3391                       |
| semantic-layer   | `nx.json` lists `@zukhruf/nx/lint`                | #8758 (datahub)             |
| offers-evals     | `nx.json` lists `@zukhruf/nx/lint`                | offers-evals commit 7fd9864 |
| meddit           | `preset` writes `@zukhruf/nx/lint` into `nx.json` | #4606                       |
| tokenshare       | `nx.json` lists `@zukhruf/nx/lint`                | tokenshare 4b60742          |

The umbrella item is #3335.

## api-report

Each push of a published package releases it, and the diff of a `.ts` file does not say which of its lines are public. The `api-report` area gives each published package one committed report of its public API for each entry point, written by Microsoft's [API Extractor](https://api-extractor.com/) from the declaration files of the build. A change of the API is then a diff of a report, and a stale report fails a check ([ADR 0034](./docs/adr/0034-api-extractor-writes-one-committed-api-report-for-each-types-entry-of-a-published-package.md)).

### Use the api-report area

You need Nx 24.0.6 or later and a `build` target that emits declaration files, such as the one of `@nx/js/typescript`. Add the plugin to `plugins` in `nx.json`:

```json
{
  "plugins": ["@zukhruf/nx/api-report"]
}
```

Write the reports once, and commit `etc/` of each project:

```sh
npx nx run-many -t api-report:update
```

Then `npx nx run <project>:api-report` fails while a report differs from the build, and prints the diff. After a change of the API, run `npx nx run <project>:api-report:update` and commit the reports with the change.

Add `**/etc/*.api.md` to `.prettierignore`: API Extractor writes its own format, and `format:check` reads each file of a project.

### Signature of the api-report area

```ts
// @zukhruf/nx/api-report
export const createNodes: CreateNodes;
```

The plugin takes no options.

### Which projects get the api-report targets

A project root gets both targets when its `package.json` has a `name`, is not `private`, and has an `exports` entry whose top-level `types` condition names a declaration file (`.d.ts`, `.d.mts` or `.d.cts`). A shorthand `exports` with only conditions is the entry `.`. An entry that names its types only in a nested condition gets no report.

| Target              | Runs                                                               | Cache | Writes                            |
| ------------------- | ------------------------------------------------------------------ | ----- | --------------------------------- |
| `api-report`        | API Extractor in production mode on each entry, after `build`      | yes   | nothing                           |
| `api-report:update` | API Extractor with `localBuild: true` on each entry, after `build` | no    | the reports that differ in `etc/` |

`api-report` fails when a report differs, when a report is missing, and when a report in `etc/` has no entry. `api-report:update` writes each report that differs and deletes each report in `etc/` that no entry gives. The two are separate targets, not one target with a flag: Nx caches by inputs and arguments, so a cached writing run would skip a write after the reports were restored ([ADR 0002](./docs/adr/0002-a-check-never-writes.md)).

The inputs of `api-report` are the project's `package.json`, its `etc/*.api.md`, the declaration files of the outputs of `build`, its `tsconfig.lib.json` with each file that it `extends` (a file of the workspace by its path, a tsconfig installed from npm by the lockfile entry of its package), and the runner: in a workspace that holds `@zukhruf/nx` as its source, the runner's files; installed from npm, the lockfile entries of `@zukhruf/nx` and `@microsoft/api-extractor`.

### Where each report goes

The report of an entry is `<project root>/etc/<unscoped package name>[.<subpath>].api.md`. The subpath drops its `./` and writes each `/` as `-`; the entry `.` has none.

| Package          | Entry          | Report                       |
| ---------------- | -------------- | ---------------------------- |
| `@zukhruf/nx`    | `./format`     | `etc/nx.format.api.md`       |
| `@zukhruf/nx`    | `./api-report` | `etc/nx.api-report.api.md`   |
| `@zukhruf/mutex` | `.`            | `etc/mutex.api.md`           |
| `@zukhruf/mutex` | `./sqlserver`  | `etc/mutex.sqlserver.api.md` |
| `@scope/a`       | `./sub/path`   | `etc/a.sub-path.api.md`      |

A subpath pattern, such as `"./*": { "types": "./dist/lock-stores/*/index.d.ts" }`, gives one entry for each built file it matches, and an exact key or a pattern with a longer prefix wins over it, as Node resolves `exports`: `"./remote": null` hides `./remote`. Two subpaths that give one report, such as `./a-b` and `./a/b`, stop the run with an error.

### What a report holds

Each report holds the public declarations that its entry exports, and a note for each type that the API uses and no entry exports (`ae-forgotten-export`). It holds no release tags and no TSDoc warnings. API Extractor writes each report to a temp folder before it compares, also in a check, so the runner gets `node_modules/.cache/@zukhruf/nx/api-report/<project root>` of the workspace, outside every project. The runner gives API Extractor its configuration as an object, so no project has an `api-extractor.json`, and it reads the entry as a consumer does: `module: nodenext`, each `@types` package that the project sees, and the `lib` of the project's `tsconfig.lib.json` with its `extends`, so a package whose API names a global of the `dom` lib gets its report (since f08dedce).

## opentofu

> Status: shipped (#3339).

Five projects in two workspaces run OpenTofu through Nx: the `infra` project of whatisgoingon, and four projects of text2sql (`v2-terraform`, `authx-terraform`, `desktop-terraform`, `diagnostics-terraform`). Each one copies the same targets and the same freshness script. The `opentofu` area is an Nx inference plugin. It gives the OpenTofu targets to each project that has environments. You list the plugin one time in `nx.json`. You do not copy the targets or the script.

### Use the opentofu area

You need Nx 24.0.6 or later and the `tofu` command on the `PATH`. Add the plugin to `plugins` in `nx.json`, after `@zukhruf/nx/format`:

```json
{
  "plugins": ["@zukhruf/nx/format", "@zukhruf/nx/opentofu"]
}
```

The order is necessary. Both plugins give `format` and `format:check`, and a later plugin wins the merge. In the other order, an OpenTofu project gets the Prettier targets.

A workspace that builds this package lists the plugin by path, as zukhruf does for the other areas: `"./packages/nx/src/opentofu/plugin.ts"`.

### Signature of the opentofu area

```ts
// @zukhruf/nx/opentofu
export const createNodes: CreateNodes;
```

The plugin takes no options. The commands are the same in each of the 5 copies. The differences between the copies are of a different kind, and they stay with the project (see [Give the secrets](#give-the-secrets) and [Check that a saved plan is fresh](#check-that-a-saved-plan-is-fresh)).

### Which projects get the OpenTofu targets

An **environment** is a folder `src/environments/<name>` of a project root, with at least one `*.tf` file directly in it. Each environment is one OpenTofu root module, with its own state and its own saved plan. A project root gets the OpenTofu targets when it has at least one environment. The project roots are the same as for the other areas (see [ADR 0003](./docs/adr/0003-which-roots-get-targets.md)). A `*.tf` file belongs to its nearest project root.

The plugin adds `**/src/**/*.tf` to the files that it reads. Thus Nx runs the plugin again when an environment is added or removed, or when a `.tf` file starts or stops reading the `compose.yml` of the workspace root.

Each target that works on one environment has one configuration for each environment. The options select the **default environment**: `production` when it exists, else the first environment in name order. Select another environment with `-c`:

```sh
nx run authx-terraform:preview -c staging
```

A task dependency runs with the same configuration. Thus `preview -c staging` runs `init -c staging` first.

### What each OpenTofu target runs

| Target         | Command                                                                                                                                                 | `cwd`                                   | Cached | Depends on |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------ | ---------- |
| `format`       | `tofu fmt -recursive`                                                                                                                                   | `{projectRoot}/src`                     | no     | —          |
| `format:check` | `tofu fmt -check -recursive`                                                                                                                            | `{projectRoot}/src`                     | yes    | —          |
| `typecheck`    | for each environment: `tofu -chdir=environments/<name> init -backend=false -input=false -lockfile=readonly && tofu -chdir=environments/<name> validate` | `{projectRoot}/src`                     | yes    | —          |
| `init`         | `tofu init -input=false`                                                                                                                                | `{projectRoot}/src/environments/<name>` | no     | —          |
| `preview`      | `rm -f tfplan && tofu plan -out tfplan`                                                                                                                 | the environment                         | no     | `init`     |
| `show`         | the freshness check, then `tofu show tfplan`                                                                                                            | the environment                         | no     | —          |
| `output`       | `tofu output`                                                                                                                                           | the environment                         | no     | —          |

- `format` writes. `format:check` and `typecheck` only read, as for each check ([ADR 0002](./docs/adr/0002-a-check-never-writes.md)).
- The inputs of `format:check` and `typecheck` are `{projectRoot}/src/**/*.tf`, `{projectRoot}/src/**/*.hcl` and the output of `tofu version`. When a `.tf` file under `src/` of the project reads the `compose.yml` of the workspace root by a relative path, as the `main.tf` of the [dokploy generator](#dokploy-generator) does, `typecheck` also has `{workspaceRoot}/compose.yml`, so a change of only that file makes the project affected and reaches the deploy. A project that reads a file of its own, such as `infra/compose.dokploy.yml`, does not have it. The provider lock file `.terraform.lock.hcl` is an `*.hcl` file. A new release of OpenTofu thus runs the checks again.
- `typecheck` needs no secret. `init -backend=false` reads no state, and `validate` reads no variable value. CI can run it with no secret.
- `typecheck` sets `TF_DATA_DIR=.terraform/validate`. Its `init` with no backend thus does not replace the working directory of the real `init`. text2sql already does this in its 4 projects.
- `typecheck` reads the provider lock file and does not write it (`-lockfile=readonly`). When a provider is added or its version changes, `typecheck` stops: "Provider dependency changes detected". Run `nx run <project>:init`, which writes the lock file, and commit the lock file. A new hash for another platform does not stop it: OpenTofu suppresses only that write.
- `typecheck` checks each environment. `-c` does not select one.
- `init`, `preview`, `show` and `output` need the state passphrase (see [Give the secrets](#give-the-secrets)).
- `preview` deletes the old plan first. A plan that fails thus leaves no plan for `show`.
- `show` does not depend on `preview`. It shows the plan that `preview` saved, and it stops when that plan is not fresh (see [Check that a saved plan is fresh](#check-that-a-saved-plan-is-fresh)).
- Arguments after `--` go to the last command. For example, `nx run infra:output -- -raw dokploy_api` runs `tofu output -raw dokploy_api`.

The plugin gives no `apply` target, on purpose. CI applies: main is the wanted state, and the reusable workflow `tofu-apply.yml` applies it and commits the state. A person does not apply from a laptop. Two old targets also go: `plan` is the same as `preview`, and `validate` is in `typecheck`. `refresh` stays in the project that needs it, as an override. See [ADR 0007](./docs/adr/0007-opentofu-targets-from-environments-with-no-apply.md).

### Give the secrets

The state and the saved plans are encrypted. Each project reads the passphrase from the variable `tf_encryption_passphrase`. `init`, `preview`, `show` and `output` thus start with a guard. It stops the target when `TF_ENCRYPTION_PASSPHRASE` is empty or not set. Then the target gives the value to OpenTofu as `TF_VAR_tf_encryption_passphrase`.

The plugin sets no `envFile`. Nx already loads the `.env` file of the project root for each task, and `.env.<configuration>` for a task with a configuration (`nx/dist/src/tasks-runner/task-env-paths.js`). A variable that the environment already sets wins. Thus put the secrets in `<projectRoot>/.env`, and keep that file out of Git. With no `.env` file, the target reads the environment only. An `envFile` that does not exist stops the task with an error (`nx/dist/src/executors/run-commands/running-tasks.js:553-558`).

The other secrets are different in each project, so the plugin does not check them. OpenTofu reads each variable `<name>` from `TF_VAR_<name>`, and each provider reads its own token, for example `HCLOUD_TOKEN`. Give a variable with a different name in `.env`. Nx expands `${NAME}` in the file (`dotenv-expand`):

```sh
TF_ENCRYPTION_PASSPHRASE=…
DOKPLOY_API_KEY=…
HCLOUD_TOKEN=…
TF_VAR_dokploy_api_key=${DOKPLOY_API_KEY}
```

When a variable has no value, OpenTofu asks for it, or stops with "No value for required variable". The copies checked each secret in the shell first. That check predicts the error that OpenTofu already gives.

### Check that a saved plan is fresh

`show` runs the freshness check first. The check is a Node script inside this package (`src/opentofu/scripts/check-plan-fresh.ts`). The plugin gives its path relative to the environment. The check stops `show` in two cases:

- The environment has no `tfplan`. Run `preview` first.
- A file of the project changed after `preview` wrote the plan. The message names the file.

A **file of the project** is each file under the project root that Git tracks or does not ignore (`git ls-files --cached --others --exclude-standard`). A tracked file that was deleted counts as changed. A file named `tfplan` does not count. Thus the check sees each input of the plan in the project: the environment, the modules, the scripts, `project.json`, the provider lock file, the committed state, and a template such as `authx.yml`. The `compose.yml` of the workspace root counts too when a `.tf` file of the project reads it, as the `main.tf` of the [dokploy generator](#dokploy-generator) does. The `.terraform` folders, `.env` and the plans of the other environments are ignored by Git, so a new `init` does not make the plan stale.

The copies listed the inputs by name, and the lists drifted: two copies did not list `src/modules`, and two listed a compose file outside the project root, `../compose.dokploy.yml`. Each project now keeps its plan inputs inside its root, except the `compose.yml` of the workspace. Move another template that the configuration reads into the project root.

The check needs Git. Outside a Git work tree, it stops with the error of Git. OpenTofu also refuses to apply a plan when the state changed after the plan. The check adds the files that OpenTofu does not compare.

### Override an OpenTofu target

A target in the `project.json` of a project replaces the inferred target, or merges into it. Nx applies the plugin first, then `targetDefaults`, then `project.json`. For example, a project that needs `refresh` adds it:

```json
{
  "targets": {
    "refresh": {
      "command": ": \"${TF_ENCRYPTION_PASSPHRASE:?TF_ENCRYPTION_PASSPHRASE missing}\" && TF_VAR_tf_encryption_passphrase=\"$TF_ENCRYPTION_PASSPHRASE\" tofu refresh",
      "options": { "cwd": "{projectRoot}/src/environments/production" }
    }
  }
}
```

### Migrate a workspace to the opentofu area

1. Add `@zukhruf/nx/opentofu` to `plugins` in `nx.json`, after `@zukhruf/nx/format`.
2. Delete the targets that the plugin now gives from each OpenTofu project: `init`, `format`, `format:check`, `typecheck`, `preview`, `show` and `output`. Delete `plan`, `validate` and `apply`.
3. Delete `scripts/check-plan-fresh.sh`.
4. Move the secrets with a different name to `TF_VAR_<name>` in `<projectRoot>/.env`, for example `TF_VAR_dokploy_api_key=${DOKPLOY_API_KEY}` and, for authx, `TF_VAR_otlp_headers=${AUTHX_OTLP_HEADERS}`.
5. Move a template that the configuration reads into the project root, for example `apps/v2/compose.dokploy.yml`.
6. Run `nx run <project>:typecheck`. If it stops with "Provider dependency changes detected", run `nx run <project>:init` and commit the lock file.
7. Compare `nx show project <project> --json` before and after.

| Workspace     | Projects                                                                        | Changes                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| whatisgoingon | `infra`                                                                         | `TF_VAR_dokploy_api_key` in `infra/.env`; `preview` no longer runs `typecheck` first, because `plan` validates the configuration                         |
| text2sql      | `v2-terraform`, `authx-terraform`, `desktop-terraform`, `diagnostics-terraform` | `init` no longer depends on `typecheck`; the compose files of v2 and authx move into the project roots; authx keeps its 2 environments as configurations |

### Who uses the opentofu area

| Consumer      | How                                                                                   | Record |
| ------------- | ------------------------------------------------------------------------------------- | ------ |
| whatisgoingon | `nx.json` lists `@zukhruf/nx/opentofu`, for `infra`                                   | #4612  |
| text2sql      | `nx.json` lists `@zukhruf/nx/opentofu`, for its 4 OpenTofu projects                   | #4613  |
| meddit        | the [dokploy generator](#dokploy-generator) lists `@zukhruf/nx/opentofu` in `nx.json` | #4608  |
| tokenshare    | the [dokploy generator](#dokploy-generator) lists `@zukhruf/nx/opentofu` in `nx.json` | #8333  |

The backlog item of the area is #3339.

## prisma

> Status: shipped (#3339).

Six projects in two workspaces run Prisma through Nx: `@factory/db` of factory, and five projects of text2sql (`v2-db`, `authx-db`, `desktop-db`, `db` and `@workspace/amail`). Each one copies a cached `generate` target, and five also copy the migrate targets. The `prisma` area is an Nx inference plugin. It gives the Prisma targets to each project with a `prisma.config.ts`. You list the plugin one time in `nx.json`.

### Use the prisma area

You need Nx 24.0.6 or later, and `prisma` and `@prisma/client` in the lockfile. Add the plugin to `plugins` in `nx.json`. Then add `generate` to the `dependsOn` of `typecheck` and `build` in `targetDefaults`:

```jsonc
{
  "plugins": ["@zukhruf/nx/prisma"],
  "targetDefaults": {
    "typecheck": {
      "dependsOn": ["lint", "format:check", "generate", "migrate:check", "..."],
    },
    "build": {
      "dependsOn": ["generate", "..."],
    },
  },
}
```

Keep the entries that are already in the lists. Nx skips a `dependsOn` on a target that the project does not have, so a project with no Prisma is not changed. `migrate:check` of a Postgres schema needs Docker and `@zukhruf/testing` (see [Check the migrations](#check-the-migrations)). The plugin does not change `typecheck` or `build`. Those targets belong to other plugins, as for `format:check` ([ADR 0001](./docs/adr/0001-inferred-targets-not-copied-defaults.md)). The `typecheck:generate` tag of text2sql is then not necessary. See [ADR 0008](./docs/adr/0008-prisma-targets-from-prisma-config-with-outputs-from-the-schema.md).

### Signature of the prisma area

```ts
// @zukhruf/nx/prisma
export const createNodes: CreateNodes;
```

The plugin takes no options. The commands are the same in each copy. The output folder of `generate` is different in each project, and the schema already gives it.

### Which projects get the Prisma targets

A project root gets the Prisma targets when it has a `prisma.config.ts` directly in it. Prisma 7 reads its config from that file. The project roots are the same as for the other areas (see [ADR 0003](./docs/adr/0003-which-roots-get-targets.md)). The plugin also reads the `*.prisma` files of the project. A `*.prisma` file belongs to its nearest project root.

### What each Prisma target runs

Each target runs in `{projectRoot}`.

| Target           | Command                                                                                                                                         | Cached | Depends on |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------- |
| `generate`       | `prisma generate`                                                                                                                               | yes    | —          |
| `migrate`        | `prisma migrate dev`                                                                                                                            | no     | `generate` |
| `migrate:check`  | `prisma migrate diff --from-migrations migrations --to-schema . --exit-code`, on a shadow database                                              | yes    | —          |
| `migrate:create` | `prisma migrate diff --from-migrations migrations --to-schema . --script --output migrations/<time>_<name>/migration.sql`, on a shadow database | no     | —          |
| `deploy`         | `prisma migrate deploy`                                                                                                                         | no     | —          |
| `reset`          | `prisma migrate reset`                                                                                                                          | no     | —          |
| `pull`           | `prisma db pull`                                                                                                                                | no     | —          |

- The inputs of `generate` are `{projectRoot}/**/*.prisma`, `{projectRoot}/prisma.config.ts`, and the packages `prisma` and `@prisma/client` (`externalDependencies`). Thus a new model file in `models/` runs `generate` again, and an update of Prisma does too. The copies had the whole `package-lock.json` as an input, so each update of any package ran `generate` again.
- The outputs of `generate` are the `output` folders of the `generator` blocks in the `*.prisma` files of the project. A path is relative to the file of its block, as Prisma reads it. For example, `output = "src/prisma"` in `schema.prisma` gives `{projectRoot}/src/prisma`. Nx restores these folders from the cache.
- When a `generator` block has no `output`, Prisma writes into `node_modules`. The plugin then gives `generate` with no cache, because Nx cannot restore that folder.
- `migrate`, `reset` and `pull` change the database or the schema. Run them on purpose. No target depends on them.
- Prisma reads the connection string. `prisma.config.ts` reads it from the environment, and Nx loads the `.env` file of the project root for each task.

text2sql also has a target `prisma` that runs the Prisma CLI with the arguments that you give. It stays in each project that wants it.

### Check the migrations

`migrate:check` fails when the migrations in `migrations/` do not build the schema of the project folder: a model changed with no migration, or a migration with no change of the models. It prints Prisma's diff from the migrations to the schema. `migrate:create` writes that diff as a new migration:

```sh
npx nx run @acme/db:migrate:create --name add_patient_age
npx nx run @acme/db:migrate:check
```

- Both run `src/prisma/scripts/migrate-diff.ts` of this package. The script reads the `provider` of the `datasource` block of the schema, and the shadow database follows it:
  - `postgresql`: the script takes a new, empty database from `@zukhruf/testing/postgres`, gives it to Prisma as `SHADOW_CONNECTION_STRING`, and drops it after the diff. Prisma replays the migrations there. So the targets need Docker and `@zukhruf/testing`, as the tests of a db package do, and no `.env` entry, dev database or CI step. A `SHADOW_CONNECTION_STRING` in `.env` or in the shell is not used, so its database is never emptied. `prisma.config.ts` must read `datasource.shadowDatabaseUrl` from `SHADOW_CONNECTION_STRING`, as the [prisma generator](#prisma-generator) writes it. Else Prisma stops with "You must set `datasource.shadowDatabaseUrl`".
  - `sqlite`: the script sets no `SHADOW_CONNECTION_STRING` and starts no database. With no shadow URL, Prisma replays the migrations on an in-memory SQLite database. The targets need no Docker and no `@zukhruf/testing` (#5625).
  - Another provider: the script stops before Prisma with an error that names the provider.
- The schema is the project folder (`--to-schema .`), with each `*.prisma` file under it, as `schema: '.'` of the generated config. A diff to `schema.prisma` alone removes every table that `models/*.prisma` holds.
- The folder name of `migrate:create` is the UTC time to the second and the name, as `prisma migrate dev` names it. With no change, the file is `-- This is an empty migration.`, for SQL that you write. `migrate:create` needs no TTY and no dev database, where `migrate dev --create-only` refuses a data-loss warning with no TTY. Its SQL can still fail on a table with rows, for example a required column with no default: edit it before `deploy`.
- `migrate:check` is cached on the `*.prisma` files, `prisma.config.ts`, the migrations and the package `prisma`. The [prisma generator](#prisma-generator) adds it to `targetDefaults.typecheck.dependsOn`. See [ADR 0018](./docs/adr/0018-migrate-check-diffs-the-migrations-on-a-shadow-database-that-it-makes.md).

### Migrate a workspace to the prisma area

1. Add `@zukhruf/nx/prisma` to `plugins` in `nx.json`.
2. Add `generate` to `targetDefaults.typecheck.dependsOn` and `targetDefaults.build.dependsOn`. Add `migrate:check` to `targetDefaults.typecheck.dependsOn`, as the [prisma generator](#prisma-generator) does (commit 19a4bd37, `src/generators/prisma/generator.test.ts`). `migrate:check` of a Postgres schema needs Docker and `@zukhruf/testing` (see [Check the migrations](#check-the-migrations)).
3. Delete `generate`, `migrate`, `deploy`, `reset` and `pull` from each Prisma project, and the `typecheck` entry that only adds `generate`.
4. Delete the `typecheck:generate` tag and its `targetDefaults` filter.
5. Compare `nx show project <project> --json` before and after.

| Workspace | Projects                                      | Changes                                                                                                                       |
| --------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| factory   | `@factory/db`                                 | the project gets `reset` and `pull`; `build` gets `generate` from `targetDefaults`                                            |
| text2sql  | `v2-db`, `authx-db`, `desktop-db`, `db`       | `migrate` depends on `generate`, not on `build`; `desktop-db` gets `deploy`; `bundle` keeps its own `dependsOn` on `generate` |
| text2sql  | `@workspace/amail` (`tools/playground/amail`) | it has a `prisma.config.ts`, so it gets the targets too; its `generate` in `package.json` goes; the output is `prisma/client` |

### Who uses the prisma area

| Consumer | How                                                                               | Record |
| -------- | --------------------------------------------------------------------------------- | ------ |
| text2sql | `nx.json` lists `@zukhruf/nx/prisma`                                              | #4613  |
| meddit   | the [prisma generator](#prisma-generator) lists `@zukhruf/nx/prisma` in `nx.json` | #4607  |
| factory  | not yet: its `nx.json` does not list `@zukhruf/nx/prisma`                         | #4611  |

The backlog item of the area is #3339.

## mod

> Status: shipped (#8921).

A Claude Code mod is a plugin whose hooks file has a `modules` key: TypeScript that Claude Code loads in the session. Claude Code writes the types of a mod, `.claude-plugin/types/` and a `tsconfig.json` in the plugin root, when it loads the plugin. Both are git-ignored, so lint and tsc of a fresh checkout have no types. Three projects in two repos copied the targets that write them: `coding-mods` and `personal-mods` of agent-plugin, and `backlog-tickets` of agent-backlog. The `mod` area is an Nx inference plugin. It gives the mod targets to each project that owns a mod.

### Use the mod area

You need Nx 24.0.6 or later, and the `claude` CLI on the PATH of the tasks. Add the plugin to `plugins` in `nx.json`, after `@nx/js/typescript` and `@zukhruf/nx/test`, and give each mod a `project.json` with a name:

```jsonc
{
  "plugins": [
    { "plugin": "@nx/js/typescript", "options": {} },
    "@zukhruf/nx/test",
    "@zukhruf/nx/mod",
  ],
}
```

The targets of a later plugin replace a target of the same name with another command, so the mod's `typecheck` replaces the one of `@nx/js/typescript`. The `targetDefaults` that `init` writes make `lint`, `typecheck` and `test` depend on `generate` and hash its output ([ADR 0019](./docs/adr/0019-a-task-that-reads-generated-code-runs-its-generator-first-and-hashes-its-output.md)), so the area adds no `dependsOn`. Keep `.claude-plugin/types/` in `.gitignore`, and the plugin root's `tsconfig.json` too unless the plugin commits its own.

### Signature of the mod area

```ts
// @zukhruf/nx/mod
export const createNodes: CreateNodes;
```

The plugin takes no options.

### Which projects get the mod targets

A hooks file makes its plugin a mod when its JSON has a `modules` array and the plugin loads it: it is the plugin's `hooks/hooks.json`, or a path of any file name that the `hooks` field (a string or an array) of `.claude-plugin/plugin.json` names. The plugin root is the folder that holds `.claude-plugin/plugin.json`. The project that owns the mod is the nearest project root above the hooks file, and it must be the plugin root or a folder inside it:

| Layout               | Plugin root                 | Hooks file                                   | Project root                |
| -------------------- | --------------------------- | -------------------------------------------- | --------------------------- |
| agent-plugin's mods  | `apps/coding`               | `apps/coding/mods/hooks/hooks.json`          | `apps/coding/mods`          |
| agent-backlog's mods | `backlog-tickets`           | `backlog-tickets/hooks/hooks.json`           | `backlog-tickets`           |
|                      | `apps/eval/search/plan-mod` | `apps/eval/search/plan-mod/hooks/hooks.json` | `apps/eval/search/plan-mod` |

The project roots are the same as for the other areas, so a mod with no `project.json` gets no project ([ADR 0003](./docs/adr/0003-which-roots-get-targets.md)). A hooks file that is missing or is not JSON is no mod. A plugin has one mods hooks file: Claude Code does not load a plugin with two. So a plugin with two stops the graph of the mod area with an error that names the plugin and both files, and the test area only gives their project no `node --test`.

### What each mod target runs

| Target      | Command                                                                                                        | Runs in         | Cached |
| ----------- | -------------------------------------------------------------------------------------------------------------- | --------------- | ------ |
| `generate`  | `node <package>/mod/scripts/generate.js <plugin root>`: `claude --plugin-dir <plugin root> -p /reload-plugins` | `{projectRoot}` | yes    |
| `typecheck` | `tsc -p tsconfig.json`                                                                                         | `{projectRoot}` | yes    |
| `test`      | `claude plugin test {projectRoot}`                                                                             | workspace root  | yes    |

- `generate` deletes `.claude-plugin/types/`, then loads the plugin in a headless session with `CLAUDE_CODE_PLUGIN_DIR_WATCH=1`, which makes Claude Code write the types (changelog 2.1.295). `/reload-plugins` is a local command: the session asks no model, needs no login and ends by itself, in 0.4 s. The session also gets `ANTHROPIC_BASE_URL=http://127.0.0.1:9` and `ANTHROPIC_API_KEY=invalid`, so a later Claude Code that sent the prompt to a model could not spend. It gets no `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_USE_FOUNDRY`, whose routes would pass by the base URL.
- `generate` fails when `claude-code/index.d.ts` is missing after the run, or when its first line is not `// Written by Claude Code <claude --version>.`. A run with no `CLAUDE_CODE_PLUGIN_DIR_WATCH` ends with exit code 0 and writes nothing. With no `claude` on the PATH, it fails with `needs the claude CLI on the PATH`.
- The inputs of `generate` are the plugin's `.claude-plugin/plugin.json`, the hooks file and `claude --version`. The code of the hooks is no input: the types follow the version and the manifests. Its outputs are `.claude-plugin/types` of the plugin root, and the plugin root's `tsconfig.json` when Nx does not list it (it is git-ignored or missing). Claude Code writes that `tsconfig.json` only when the plugin has none, so a committed one is the plugin's own: it is no output, and a cache replay does not write over it.
- `typecheck` reads the project's `tsconfig.json`: the one that Claude Code writes when the plugin root is the project, or the project's own, which extends `.claude-plugin/types/tsconfig.json`. Its inputs are the project files and the output of each task that it depends on.
- `test` is keyed by the project files, the plugin's `.claude-plugin/plugin.json` (`claude plugin test` reads the defaults of its `userConfig`, and the manifest may sit above the project) and `claude --version`. The [test area](#test) gives a mod project no `node --test`.

### Migrate a workspace to the mod area

1. Add `@zukhruf/nx/mod` to `plugins` in `nx.json`, after `@nx/js/typescript` and `@zukhruf/nx/test`.
2. Give each mod a `project.json` with its `name`, and delete the `types`, `lint`, `typecheck` and `test` targets that it copied. A project's own `tsconfig.json` and `eslint.config.mjs` stay.
3. Check that `targetDefaults` of `lint`, `typecheck` and `test` depend on `generate`, as `init` writes them (ADR 0019).
4. Compare `nx show project <project> --json` before and after, then run `nx run <project>:typecheck` with no `.claude-plugin/types`.

### Who uses the mod area

| Consumer      | How                                                                                   | Record        |
| ------------- | ------------------------------------------------------------------------------------- | ------------- |
| agent-plugin  | `coding-mods` and `personal-mods` (agent-plugin 7a58e71; C18 deleted)                 | #8959         |
| agent-backlog | `backlog-tickets` (agent-backlog 422941f) and `eval-plan-mod` (agent-backlog 83e73f6) | #8889, #10141 |

The backlog item of the area is #8921.

## dataset

> Status: shipped (#9426).

Every dataset of these repos is a Hugging Face dataset: a `README.md` card whose `configs` name the data files of each split. A data file that no split names is a file that `load_dataset` never reads, and a split path that matches no file makes it fail. The `dataset` area is an Nx inference plugin. It gives each project tagged `type:dataset` a `dataset` target that checks the project folder against its card with `DatasetRepository` of [`@zukhruf/hugging-face`](../hugging-face/README.md) ([ADR 0037](./docs/adr/0037-a-dataset-project-gets-a-dataset-target-that-checks-its-folder-against-its-card.md)). The rule `no-untagged-dataset` of `@zukhruf/eslint` makes a project named `…dataset` carry the tag, and the [dataset generator](#dataset-generator) writes a new dataset project that passes both.

### Use the dataset area

You need Nx 24.0.6 or later. `init` writes the plugin into `plugins` in `nx.json`, and the `add-dataset-plugin` migration adds it to a repo that ran `init` before; in another repo, add it by hand. Tag each dataset project:

```json
{
  "plugins": ["@zukhruf/nx/dataset"]
}
```

```json title="packages/dataset/project.json"
{ "name": "dataset", "tags": ["type:dataset"] }
```

Then `npx nx run dataset:dataset` exits 0 and prints nothing when the card names every data file, and fails with one line for each problem:

```
README.md: the split "test" of the config "pages" names "data/test.jsonl", which matches no data file.
"data/dev.jsonl": no split of any config in README.md names this data file.
```

### Signature of the dataset area

```ts
// @zukhruf/nx/dataset
export const createNodes: CreateNodes;
```

The plugin takes no options.

### What the dataset target runs

A project root gets the target when the `tags` of its `project.json` or the `nx.tags` of its `package.json` hold `type:dataset`; Nx merges both. The project roots are the same as for the other areas ([ADR 0003](./docs/adr/0003-which-roots-get-targets.md)).

| Target    | Command                                   | Runs in         | Cached | Writes  |
| --------- | ----------------------------------------- | --------------- | ------ | ------- |
| `dataset` | `node <package>/dataset/scripts/check.js` | `{projectRoot}` | yes    | nothing |

- The script prints, on stderr, a line for each problem: no `README.md` or a card that names no config, a card that `DatasetCard` refuses, a config that declares no `data_files`, a split path that matches no data file, each other [problem of `@zukhruf/hugging-face`](../hugging-face/README.md#errors), and a data file that no split names. The line of a problem of `@zukhruf/hugging-face` is the file of the configs, the `message` of the problem and a full stop. The `message` names each data file of the problem, and gives each name in quote marks, with its escapes and cut after 128 characters. The file of the configs is `README.md`, or `.huggingface.yaml` when that file has the key `configs`. The line of an undeclared data file starts with that data file, in the same quote marks. The line of a refused card is the message of the error, which starts with the file and has the line of the file when the fault has a place in the YAML, and a full stop. No other line comes with it.
- A config must declare its `data_files`, also when the search of datasets finds them, because the search guesses from names.
- A dataset project also holds code, so these are no data: each `node_modules`, and at the root `src`, `dist`, `package.json`, `project.json` and `tsconfig*.json`. `@zukhruf/hugging-face` says which of the other files are data.
- The plugin does not import `@zukhruf/hugging-face`: Nx loads a plugin while it builds the graph, before any build, so only the script imports it, when the task runs.
- The inputs are the project's files (`default`) and the checker: installed from npm, the lockfile entry of `@zukhruf/nx`, whose edges reach `@zukhruf/hugging-face`; in a workspace that holds `@zukhruf/nx` as its source, as zukhruf does, the script's file and the `src` of `@zukhruf/hugging-face` and of the workspace packages it depends on, with their test files left out, and the packages those install as `externalDependencies`. There, the script runs with `--conditions=@zukhruf/source`, so the target needs no build.

### Migrate a workspace to the dataset area

1. Run `npx nx migrate` to `@zukhruf/nx` 0.8.676 or later: its migration `add-dataset-plugin` adds `@zukhruf/nx/dataset` to `plugins` in `nx.json`, as `init` writes it in a new workspace.
2. Tag each dataset project `type:dataset`, and give it a `README.md` card whose `configs` name the data files of each split.
3. Run `npx nx run-many -t dataset`, and fix each line it prints.

## migrations

A change to what a generator writes reaches a repo that ran the generator before through an Nx migration. So does a change of a zukhruf package that breaks callers in a way a program can rewrite (a renamed or removed export, a constructor's shape): its migration rewrites the host's source in each repo that uses the package. And so can a lint rule that a zukhruf package adds: `fix-new-eslint-reports` fixes what the new rules of `@zukhruf/eslint` report. In a repo that installs the pre-push hook of `@zukhruf/git-hooks`, its bump runs the migrations when it moves `@zukhruf/nx`, and commits what they wrote with the move ([Bring the repo to the newest release of a scope](../git-hooks/README.md#bring-the-repo-to-the-newest-release-of-a-scope)). In any repo, they run when someone runs:

```sh
npx nx migrate @zukhruf/nx@latest
npx nx migrate --run-migrations
```

`nx migrate` moves every published @zukhruf package with `@zukhruf/nx` (`packageGroup`) in the root package.json, and `move-zukhruf-pins-in-project-manifests` moves the same packages in each project's package.json that pins them. A migration of generated output adds only what is missing, writes what the generators write now, and returns the step to take by hand as a next step where a file lost the shape that the generator wrote; a migration of a breaking change rewrites the host's source with the TypeScript compiler API and returns each rewrite and each case it cannot prove, with its file and line, as next steps; a migration of lint rules runs the rules and their fixers through the ESLint that the repo has installed, in JavaScript files too, and returns what the rules still report as next steps, not what a fixer changed. A migration returns `{ nextSteps }`, and Nx prints them in its Next steps block after the whole run. `packageJsonUpdates` in `migrations.json` move each third-party peer that the generators install to its pin in `versions.ts` (`@opentelemetry/api` only to 1.9.0, the lowest version that the @zukhruf packages take, ADR 0042), in the root package.json of a repo that has it, so a narrower peer range does not stop npm, and `move-peers-in-project-manifests` moves a project's pin of the same package to the version that `nx migrate` wrote in the root package.json, so the root and the apps install one copy. [ADR 0017](./docs/adr/0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md) has the rules.

The table has one row for each migration of `migrations.json`. The pre-commit hook of this repository refuses a commit whose `migrations.json` and table disagree, and names each migration with no row and each row with no migration.

| Migration                                     | Version | Brings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `add-portless-proxy-env`                      | 0.8.40  | `PORTLESS_UNPRIVILEGED=1` and `PORTLESS_HTTPS=1` in `targetDefaults.portless` (#4768)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `add-local-postgres`                          | 0.8.40  | the root `compose.dev.yml`, `up` and `down` of each db package, the local `CONNECTION_STRING`, and `^up` in its backend serve (ADR 0012 decisions 16 and 17)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `node-env-production`                         | 0.8.40  | the NODE_ENV configuration of ADR 0016 (nx.json defaults, target env, the web exceptions, `.env.example`, the workflow env, `ALLOWED_ORIGINS`), and a log of each NODE_ENV read in source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `add-prisma-client-inputs`                    | 0.8.40  | `...` and `{ "dependentTasksOutputFiles": "**/*.ts" }` in the `inputs` of `targetDefaults.typecheck` and `.build` of a repo with `@zukhruf/nx/prisma`, so a schema change rebuilds the db package (#4826); since 0.8.60 it writes the rule of ADR 0019                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `add-migrate-check`                           | 0.8.44  | `migrate:check` in `targetDefaults.typecheck.dependsOn` of a repo with `@zukhruf/nx/prisma`, so the typecheck of a db package fails when its migrations do not build its schema (#4937, ADR 0018)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `add-generated-source-defaults`               | 0.8.60  | the rule of ADR 0019 in a repo whose `nx.json` lists the three plugins of `init`; removes the `dependsOn: ["^sdk"]` of a web `test` target; logs each other target that hides the rule (#5219)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `add-sdk-build-edges`                         | 0.8.69  | `build-deps` in each node-app backend; `implicitDependencies` on the backend, `dependsOn: ["^build-deps"]` and the inputs of ADR 0021 in its client's `sdk`; when either file is not the one `node-app` wrote, or the client has no stub, changes neither and logs both edits (#5102)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `rename-eslint-react-config`                  | 0.8.66  | `zukhruf.configs['shadcn']` for `zukhruf.configs['react']` or `.react` (whatever the default import of `@zukhruf/eslint` is called) and `'zukhruf/shadcn'` for `'zukhruf/react'` in an `extends` array, in each `eslint.config.*`; `@zukhruf/eslint/react` stays; logs each edit (#5263, ADR 0017 decision 10)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `move-peers-in-project-manifests`             | 0.8.818 | an entry's version of `packageJsonUpdates` in each project's package.json that declares the package, only when the root package.json declares it at that version (an entry older than the installed @zukhruf/nx, or a package the root does not declare, moves nothing), in its section, never down, never into a project without it; logs each move and the npm install it needs (#5296, #5689, ADR 0017 decision 9)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `type-check-config-files`                     | 0.8.116 | the `tsconfig.scripts.json` of ADR 0022 and its reference in each node-app and db package that has none; the `hooks` project and the `./.husky` reference when `.husky/project.json` is missing; deletes an `allowDefaultProject` block a generator wrote once a tsconfig covers its files; a file named by a block that stays gets no tsconfig, and each block no generator wrote is logged (#5649)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `move-zukhruf-pins-in-project-manifests`      | 0.8.117 | each `packageGroup` package that a project's package.json pins in `dependencies` or `devDependencies` moves to the root's `@zukhruf/nx` version, in the style of its pin; a peer range stays and is logged when it excludes that version; logs each move (#5688, ADR 0017 decision 11)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `add-max-cache-size`                          | 0.8.252 | `maxCacheSize: "1GB"` in the `nx.json` of a repo whose `nx.json` lists the three plugins of `init`, when it has no cap; a cap that is there stays (#6692, ADR 0024)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `add-nx-remote-cache`                         | 0.8.263 | in each job of `.github/workflows/ci.yml` that uses `JanuaryLabs/zukhruf/.github/actions/setup-workspace@<ref>` and runs Nx tasks, the `nx-cache` environment on a push (`deployment: false`) and the `setup-workspace` inputs `nx-cache-server` and `nx-cache-token`; a job that names another environment, or whose `with:` is an alias of a map that lacks the inputs or holds no inputs, stays with a next step; so does a `ci.yml` that is not valid YAML, or whose text the new lines do not fit into (#6678, #6858, ADR 0025)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `exclude-documentation-from-production`       | 0.8.347 | `!{projectRoot}/README.md`, `!{projectRoot}/CONTEXT.md`, `!{projectRoot}/CHANGELOG.md` and `!{projectRoot}/docs/**` in `namedInputs.production` of a repo whose `nx.json` lists the three plugins of `init`, or `init`'s whole `production` when it has none, so the test target keys a project by the `production` files of its dependencies (#7104, ADR 0023)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `add-playwright-mcp-gitignore`                | 0.8.342 | `.playwright-mcp/` in the `.gitignore` of a repo whose `nx.json` lists the three plugins of `init`, when the file has neither `.playwright-mcp/` nor `.playwright-mcp` (#4767, #7720)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `keep-side-effect-imports-in-place`           | 0.8.350 | `"importOrderSideEffects": false` in the root `.prettierrc` of a repo whose `nx.json` lists the three plugins of `init`, when the key is missing; a value that is there stays, and a repo with no `.prettierrc` gets none (#7213)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `remove-docker-global-setup`                  | 0.8.375 | `test:docker` removed from the tags of each `project.json` and `package.json`, and a project's `src/testing/docker-global-setup.ts` deleted when it only re-exports `@zukhruf/testing/docker-global-setup`; a richer setup, or one that a target names, is logged and left (#7229)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `use-eslint-tailwind-export`                  | 0.8.381 | the default import of `@zukhruf/eslint/tailwind` in each eslint.config in place of `zukhruf.configs['tailwind']`, `zukhruf.configs.tailwind` and `'zukhruf/tailwind'` in an `extends` array, and a default import of `@zukhruf/eslint` that nothing reads then removed; a CommonJS config is logged for a hand edit (#6226)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `use-erasable-syntax-only`                    | 0.8.382 | `"erasableSyntaxOnly": true` in the `compilerOptions` of the root `tsconfig.base.json` of a repo whose `nx.json` lists the three plugins of `init`, when the key is missing: Node's type stripping cannot erase enums, namespaces and parameter properties, and the compiler then refuses them, so `zukhruf/no-enum` can go; a value that is there stays (a `false` is logged), a `tsconfig.base.json` that Nx cannot parse is logged and left, and the file keeps its comments and formatting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `use-package-json-repository-rules`           | 0.8.383 | `'manifest/require-repository-directory'` in each eslint.config in place of `'manifest/provenance-repository'`, whose checks `eslint-plugin-package-json` now makes but for a missing `repository.directory`; in a repo whose eslint.config imports `@zukhruf/eslint/nx`, a `repository` URL string as `{ "type": "git", "url" }`, with the manifest's folder as `directory` below the root; each change is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `remove-vite-commonjs-options`                | 0.8.386 | `commonjsOptions: { transformMixedEsModules: true }`, which the react-app and ui-package generators wrote, removed from the `build` of each vite.config: Vite 8 marks it deprecated as a no-op, and `@typescript-eslint/no-deprecated` fails lint on it; a `commonjsOptions` with any other value is the host's own setting, so it stays and its file is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `move-vite-hmr-options-to-ws`                 | 0.8.395 | `clientPort`, `protocol`, `host`, `port`, `path`, `timeout` and `server` moved from `server.hmr` to a `server.ws` in its place in each vite.config, as the react-app generator now writes it: Vite 8 marks those keys of `server.hmr` deprecated in favor of `server.ws`, and `@typescript-eslint/no-deprecated` fails lint on them; the other keys (`overlay`) stay under `hmr`, an `hmr` left empty goes, and an `hmr` whose `server` already has `ws`, that spreads an object or whose value is not an object (or `condition ? {…} : undefined`) stays and its file is logged (#7636)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `add-merge-upstream-to-pre-push`              | 0.8.402 | `new MergeUpstream()` as the first step of the `prePush([…])` of `@zukhruf/git-hooks` in `.husky/pre-push.ts`, and `MergeUpstream` in its import, as `init` writes it now (git-hooks ADR 0008); a hook that names `MergeUpstream` already stays, and one with no such call stays and is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `add-preset-hook-steps`                       | 0.8.487 | `new NewestRelease({ scope: '@zukhruf' })` right after `new MergeUpstream()`, or first without it, in the `prePush([…])` of `.husky/pre-push.ts`, and `new NoBreakingChange()` and `new NoAttributionTrailer()` last in the `commitMsg([…])` of `.husky/commit-msg.ts`, each with its import, as `init` writes them now (ADR 0033); a step that the hook names already stays, and a hook with no such call stays and is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pin-root-hono`                               | 0.8.489 | the exact `hono` that the projects' package.json files pin, in the root `devDependencies` of a root with no `hono`, as `node-app` writes it now, so npm installs one copy (#7272); a root that declares `hono` stays, a range is no pin, and projects that pin different versions leave the root as it is and are logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `add-library-eslint-config`                   | 0.8.531 | the `eslint.config.mjs` that `library` writes now, which spreads the root config and its `modernNodeRecommended`, in each project with a `project.json` of `projectType: library` beside a `tsconfig.lib.json` and no eslint.config of its own: the root applies Modern Node to config files only, so no rule of it reached a library's source; a `tsconfig.lib.json` that names the DOM or JSX is browser code and gets none, and a root `eslint.config.mjs` that exports no `modernNodeRecommended` writes nothing and is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `add-opentofu-dockerignore`                   | 0.8.539 | `**/*.tfstate`, `**/*.tfstate.*`, `**/*.tfvars`, `**/*.tfvars.json` and `**/tfplan`, and `**/.terraform` for a repo set up before dokploy wrote it, in the root `.dockerignore` of a repo whose `infra/compose.dokploy.yml` dokploy wrote, each only when missing: the backend image copies the whole workspace into its build stage, and the state's backups are plaintext (#5965)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `use-no-unused-flags`                         | 0.8.544 | `"noUnusedLocals": true` and `"noUnusedParameters": true` in the `compilerOptions` of the root `tsconfig.base.json` of a repo whose `nx.json` lists the three plugins of `init`, when a key is missing: the compiler reports unused locals and parameters, and `@typescript-eslint/no-unused-vars` stays off; a value that is there stays (a `false` is logged), a `tsconfig.base.json` that Nx cannot parse is logged and left, and the file keeps its comments and formatting. After it, the repo's typecheck fails on each unused import, local and parameter, and on each unread `using` or `await using` binding (TypeScript 7 reports these): give a required parameter or a disposal binding a leading `_`, and delete the rest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `add-api-report-checks`                       | 0.8.561 | `new ReleaseType()`, `new FixTest()` and `new ConsumerItems()` last in the `commitMsg([…])` of `.husky/commit-msg.ts`, each with its import; `@zukhruf/nx/api-report` in the `plugins` and `**/etc/*.api.md` in the `.prettierignore` of a repo whose `nx.json` lists the three plugins of `init`; and, where `nx.json` registers the plugin, `'api-report'` last in the `targets` of the `new Build(…)` of `.husky/pre-push.ts` (a `Build` with no `targets` gets `['build', 'api-report']`), as `init` writes them now (#8368, ADR 0034). A step or target that is there stays; a hook with no such call, or a `Build` whose targets are no array literal, stays and is logged. A repo with a published package is told to run `npx nx run-many -t api-report:update` and commit the reports before its next push, because the pre-push `Build` checks them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `rename-root-package-that-names-a-project`    | 0.8.586 | `@<name>/source` (`@<scope>/source` for `@<scope>/<name>`), Nx's name for a workspace root, as the `name` of the root `package.json` and the `name` and `packages[""].name` of `package-lock.json`, when another project has the root's name: a `project.json` `name`, or the name of a `package.json` that a `project.json` sits beside or the npm workspaces globs match. The root is a project since ADR 0035, Nx names it from its `package.json`, and on two projects of one name Nx stops every command, or drops the other project with no error when its name comes from a `project.json` (elt lost `packages/elt` on 0.8.585). A root whose new name is taken too stays and is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `remove-root-lint-hook-steps`                 | 0.8.587 | No `new WorkflowChecks()` or `new MarkdownChecks()` in the `preCommit([…])` of `.husky/pre-commit.ts`, and neither name in its import of `@zukhruf/git-hooks`, which goes when it names nothing else. The root project's cached lint lints the root docs, `.github` and the root manifests (ADR 0035), so `@zukhruf/git-hooks` drops both steps, and a hook that still imports them fails to compile. A hook with neither step stays as it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `move-backends-to-hono-5`                     | 0.8.639 | in each backend that `node-app` wrote, `hono`, `evlog`, `@sdk-it/hono` and `@hono/node-server` of its package.json at the pins of `node-app`, in their section and never down, so the backend installs one hono 5 (#8159, #7272); a route step of `evlogRequestContext` in `src/logging.ts` that `node-app` wrote, which stamps, through `matchedRoutes()` of `hono/route`, the first matched route whose handler takes no `next`, because Hono 5 restores `c.req.routeIndex` after `next()` and the old `routePath(context)` named the middleware itself; a `logging.ts` that calls `routePath()` in another form stays, and each call is logged with its file and line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `move-backends-to-zukhruf-evlog`              | 0.8.639 | in each backend that `node-app` wrote, `src/logging.ts`, `src/app.ts`, `src/env.ts`, `src/server.ts` and the `src/routes/ui.route.ts` of `pair` as 0.8.840 wrote them, on `@zukhruf/evlog` (#6701); `send-backend-logs-over-otlp` then moves the log: `serverPreset()` sets the level from the status and redacts, `requestLogging(config)` of `@zukhruf/evlog/hono` stamps the request id and the route, a `FileSink` when `LOG_DIR` is set, `DEPLOYMENT_ENVIRONMENT` and `BUILD_SHA` on each event, `log.error` in place of `logError`; `@zukhruf/evlog` and `@opentelemetry/api`, which the new `logging.ts` needs, in the backend's `dependencies` and `DEPLOYMENT_ENVIRONMENT=local` in its `.env.example` and `.env`; `NODE_NO_WARNINGS=1` in the env of its `serve` target and in its `Dockerfile`, because the new `logging.ts` logs each warning of the process (#10171), or a next step with the line to add where the last stage of a `Dockerfile` has not one whole `ENV` line of `node-app` or a `package.json` has no `serve` target; a value that `serve` has stays, and a `Dockerfile` that already names the variable in any stage, other than in `node-app`'s own lines in the last one, is left as it is, with a next step to check by hand what its last stage sets; a `logging.ts` that is not the one `node-app` wrote, an `app.ts`, `env.ts` or `server.ts` that lost its lines, or a module that imports `logError`, `evlogMiddlewareOptions` or `evlogRequestContext` leaves the backend as it is, each file logged                                                                                             |
| `add-deployment-environment-to-dokploy-stack` | 0.8.639 | `DEPLOYMENT_ENVIRONMENT = "production"` in the env map of module `stack` in the `main.tf` that `dokploy` wrote, above the marker, because `node-app`'s `env.ts` requires it (#6701); a `main.tf` that sets it keeps its value, and one without the marker is left as it is and logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `move-model-cache-to-database`                | 0.8.642 | each statement that applies or checks a declaration of `SqliteModelCacheStore`, `SqlServerModelCacheStore`, `Collection` (with its `cacheDeclaration`), `DecisionService` or `EventDetector` removed, since each provisions its own tables at its first operation (root ADR 0016); `SqliteModelCacheStore`, an awaited `SqlServerModelCacheStore.open` with a literal `schema.name` and `MemoryModelCacheStore` as a `ModelCacheStore` over a `SqliteDatabase` or `SqlServerDatabase`, the one of `MemoryModelCacheStore` over `open(':memory:')` of `@zukhruf/sqlite-open`; `Collection` (also inline as an `EventDetector`'s `vectors`), `EventDetector` and `DecisionService.load` given a `SqliteDatabase`, with a log of a connection that a file then wraps in more than one; the imports to match, each under the name the file already gives it, else its plain name, else a scope-prefixed alias such as `ZukhrufSqlServerDatabase` that it logs, and `@zukhruf/database`, with `@zukhruf/sqlite-open` for a file that now opens one, at the range of `@zukhruf/model-middleware`, `embeddings`, `vector-decisions` or `event-detection` in the nearest package.json that declares one; anything else stays, logged with its file, line and the step by hand                                                                                                                                                                                                                                                                                                                                                                    |
| `move-backends-to-sdk-it-field-builder`       | 0.8.645 | in each backend that `node-app` wrote, a declared `@sdk-it/hono` below the pin of `node-app` (0.53.17, whose `validate()` is a field builder since 0.53.15) at that pin, in its section and never down, because `node-app` pins it in the backend alone and `move-peers-in-project-manifests` moves only a package the root package.json declares; the routes `node-app`, `pair` and `auth` write hold no `{ select, against }` field, so no file of theirs changes, and Nx runs sdk-it's own `use-field-builder` only in a repo whose root declares `@sdk-it/hono`, so each moved backend is logged with the rewrite its own routes need (#9136)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `move-checkpoint-stores-to-database`          | 0.8.649 | each apply or check of the declaration of `SqliteCheckpointStore`, `PostgresCheckpointStore` or `SqlServerCheckpointStore` goes, and a spread of its statements in a host's declaration goes, logging the apply with `rows: 'replace'` it then needs, since a `CheckpointStore` over a `@zukhruf/database` `Database` provisions its tables at its first operation (checkpoint ADRs 0018 to 0022); `SqliteCheckpointStore`, an awaited `PostgresCheckpointStore.open` or `SqlServerCheckpointStore.open` (schema `'public'` or `'dbo'` if none) and `MemoryCheckpointStore` as a `CheckpointStore` over a `SqliteDatabase`, `PostgresDatabase` or `SqlServerDatabase`, the last over `open(':memory:')` of `@zukhruf/sqlite-open`; a write type as the engine of `ConsumerGroup`, `PartitionContext` or `CheckpointStore` as `'sqlite'`, `'postgres'` or `'sqlserver'` (`never` as `'sqlite'`), elsewhere as `Write` of its engine, and a store's class as a type as `CheckpointStore` of its engine; the imports to match, each under the file's name for it, else its own, else an alias it logs (`ZukhrufSqlServerDatabase`), and `@zukhruf/database`, with `@zukhruf/sqlite-open` for a file that opens one, at the range of `@zukhruf/checkpoint` of the nearest package.json that declares it; the body of each write, an engine argument naming none, a class implementing `CheckpointStore` and anything else stays, logged with its file, line and step by hand (#9064)                                                                                                                                                         |
| `move-sql-drivers-to-subpaths`                | 0.8.659 | `SqlServerDataSource`, `SqlServerTransaction`, `SqlServerDataSourceOptions` and `SqlServerConnectionStringOptions` imported from `@zukhruf/sql/mssql`, `NodePostgresQueryable` from `@zukhruf/sql/pg` and `PostgresJsQueryable` from `@zukhruf/sql/postgres-js`, no longer from the port entries `@zukhruf/sql/sqlserver` and `@zukhruf/sql/postgres`, which name no driver type now (sql ADR 0020); each import or re-export of them moves under its aliases and as a value or type into the file's import of the driver entry, else a new one, the names that stay keep the port import (`import type` when each is a type), and an import left with no name goes; an `import()`, a type `import()`, a namespace read, an `export *`, a string or JSX text, a `declare module` block, a JSDoc `@import` or a reference directive that names a port entry stays, logged with its file, line and the step by hand (#9214)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `remove-hono-variables-of-zukhruf-evlog`      | 0.8.660 | no `log` or `requestId` member of `interface ContextVariableMap` in a `declare module 'hono'` block of a project whose nearest package.json declares `@zukhruf/evlog`, whatever type the member declares, since `@zukhruf/evlog/hono` declares both beside `requestLogging()` and a host's `log?` or a type of its own fails TS2717 against it (#9225); an interface, a block or a file left empty goes, and an import binding that only those members read, such as `EvlogVariables` of `evlog/hono` and `RequestIdVariables` of `hono/request-id`; the other members stay. A project of which no file imports `@zukhruf/evlog/hono`, a file that would stop being a module, and a default or namespace import that only those members read stay, logged with its file, line and the step by hand                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `merge-newest-release-scopes`                 | 0.8.666 | `new NewestRelease({ scopes: [X] })` for each `new NewestRelease({ scope: X })` in `.husky/pre-push.ts`, and one `new NewestRelease({ scopes: [X, Y] })` at the place of the first for NewestRelease steps that stand next to each other in `prePush([…])`, with the comments above the later ones above it, since `NewestRelease` takes `scopes` and moves them in one commit (git-hooks ADR 0007, #9300); a hook without NewestRelease, or a call of another shape such as `new NewestRelease(options)`, stays and is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `rename-mssql-classes`                        | 0.8.666 | `MssqlDataSource` and `MssqlTransaction` imported from `@zukhruf/sql/mssql` in place of `SqlServerDataSource` and `SqlServerTransaction`, whose names are now driver-free ports of `@zukhruf/sql/sqlserver` (sql ADR 0019 and 0020, amended); each use of the name an import bound in the file takes the new name (a shadowing local, a property and a string stay; a shorthand property and a local export keep the old name), where the file has the new name already, the import keeps the old one (`MssqlDataSource as SqlServerDataSource`) and no use changes; an alias stays, and a re-export keeps the name the file exported; a class read through a namespace import, an `import()` or a type `import()`, or declared in an augmentation, takes the new name there; `SqlServerConnection` imported or re-exported from `@zukhruf/sql/sqlserver` as a type, joining the file's declaration of that entry, else in place of the one it left, else in a new one; an `export *`, the type of the whole module, a `require()` that the rename cannot follow, a cast, a computed key, the whole module exported or passed on, a string, a comment or JSX text, a `declare module` block or a JSDoc `@import` with a changed name, `SqlServerConnection` read through a namespace or a type `import()`, or a reference directive that names `@zukhruf/sql/mssql` stays, logged with its file, line and the step by hand (#9192)                                                                                                                                                                                                       |
| `remove-mksh-shell-variant`                   | 0.8.665 | no `mksh` property in an object literal typed `Record<ShellVariant, …>` (by a variable's or class property's type, or by `satisfies`, through parentheses and `as const`; `ShellVariant` under an alias or a namespace import too) in a TypeScript file that imports `@zukhruf/shell`, since `ShellVariant` no longer has `'mksh'` and the walk reads ksh and mksh as shells it does not read (`'unread-shell'`); every other `'mksh'` string or `mksh` property name stays, logged with its file, line and the step by hand                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `move-mutex-database-stores-to-database`      | 0.8.670 | no statement `await PostgresStore.install(…)` or `await SqlServerStore.install(…)`, since each store provisions its objects at its first `acquire`, `tryAcquire` or `isHeld` (mutex ADRs 0048 to 0052); an awaited, returned or `Promise.all` `PostgresStore.open` whose `connect` is `() => P.connect()` as `new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(P), { schema }), { heartbeatInterval, clock })`, and a `SqlServerStore.open` over the adapter of the store page as `new SqlServerStore(new SqlServerDatabase(D, { schema }), { heartbeatInterval, leaseDuration, clock })` (schema `'public'` or `'dbo'` if none); the imports to match, each under the file's name for it, else its own, else an alias it logs (`ZukhrufSqlServerDatabase`), and `@zukhruf/database`, with `@zukhruf/sql` for `NodePostgresQueryable`, at the range of `@zukhruf/mutex` of the nearest package.json that declares it; an open with a `signal`, another `connect` or a `catch` of `SchemaDriftError`, a lazy wrapper, a use of `PostgresSession`, `PostgresStoreOptions`, `SqlServerSession` or `SqlServerStoreOptions`, two databases over one source and schema, and anything else stays, logged with its file, line and step by hand (#9184)                                                                                                                                                                                                                                                                                                                                                                           |
| `move-sqlite-queue-and-notify-to-database`    | 0.8.673 | no statement `SqliteJobQueue.install(D, { rows: 'keep' })` or `Notifications.install(D, { rows })`, nor a block left with only the `using X = open(…)` it read, since each store makes its tables at its first call (sqlite-queue ADRs 0012 to 0015, sqlite-notify ADRs 0015 to 0018); `new SqliteJobQueue({ database: E, … })` and `new Notifications({ database: E, … })` as `new …(new SqliteDatabase(E), { … })`, `new Notifications({ path: P, … })` over `new SqliteDatabase(open(P, { journal: new WriteAheadLog({ synchronous: 'full' }) }))` with the close it now needs logged, `NotificationsThread.create(O)` as `new NotificationsThread(O)` (one in a `try` or a `.catch` logged), and `SqliteJobQueueSettings` as `SqliteJobQueueOptions`; the imports to match, and `@zukhruf/database`, with `@zukhruf/sqlite-open` for `open`, at the range of `@zukhruf/sqlite-queue` or `@zukhruf/sqlite-notify` of the nearest package.json that declares it; a queue that opens its own `path`, an install with `rows: 'replace'` or in a transaction, `NotificationsOptions`, `FileOptions` and `ConnectionOptions`, two `SqliteDatabase`s over one connection, and anything else stays, logged with its file, line and step by hand, and a run that changes a file logs the one-time `DROP TABLE zukhruf_notify_version` (#9371, #9372)                                                                                                                                                                                                                                                                                          |
| `add-dataset-plugin`                          | 0.8.676 | `@zukhruf/nx/dataset` in the `plugins` of a repo whose `nx.json` lists the three plugins of `init`, right after the standard plugins before it, as `init` places it; an entry that is there stays where it is (#9426, ADR 0037)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `exit-1-after-a-crash`                        | 0.8.680 | in each node-app's `src/server.ts` whose top-level `createTerminus(server, { …, useExit0: true })` has no `onShutdown`: `const crashed = new AbortController()` above it, `onShutdown` that throws the recorded crash, and `crashed.abort(<error>)` before the SIGTERM of each crash handler, so a crash exits 1 after the drain and a SIGTERM still exits 0; a file with its own `onShutdown`, or that lost the shape `node-app` wrote, stays and is logged with its line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `move-backends-to-sdk-it-0-53-43`             | 0.8.682 | in each backend that `node-app` wrote, a declared `@sdk-it/hono` below the pin of `node-app` (0.53.43, whose packages peer on `@typescript/native` `~7.1.2`) at that pin, in its section and never down, because `node-app` pins it in the backend alone and `nx migrate` writes the root package.json only; a value that names no version, such as `workspace:*`, stays (#9477)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `move-typescript-native-to-7-1`               | 0.8.682 | `@typescript/native` `npm:typescript@7.1.2` in the root package.json and in each project's package.json that declares a lower version, in its section and never down (`npm:typescript@~7.1.2` stays), because a `packageJsonUpdates` entry cannot write an npm alias (ADR 0017 decision 9); a manifest that does not declare it is not given it, and the `typescript` alias (`@typescript/typescript6` 6.0.2, its newest) stays; the log names the steps after it: `npm install`, then what TypeScript 7.1 reports, such as an exported destructuring, which 7.1 keeps as a binding pattern in the `.d.ts` and API Extractor fails on (#9477)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `serve-backends-on-node`                      | 0.8.730 | in each backend that `node-app` wrote, a `src/server.ts` tsx shebang becomes `#!/usr/bin/env node` (with `-S node --import ./src/instrumentation.ts` when the backend has one), and `@nx/js/node` joins `nx.json`'s `plugins` right after `@nx/js/tsx`, before the plugins of the generators that ran after `node-app` (#10170), so `serve` runs `node --watch src/server.ts` (#9834); once no file runs tsx (a tsx shebang, an import of tsx, a `tsx` command in a package.json, project.json or nx.json), `@nx/js/tsx` leaves `nx.json` and `tsx` the root package.json, else both stay and each use is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `name-ci-workflow-check-and-test`             | 0.8.738 | a `.github/workflows/ci.yml` named `CI` becomes `check-and-test.yml` named `Check and test`; each `workflow_run` trigger on `CI`, and each `ci.yml` in the workflows and `.github/zizmor.yml`, follows; `npm_config_include: dev` and `NX_PARALLEL: 100%` leave the `env` of each workflow and job that calls `setup-workspace@main`, which does both itself, with their comments, but one in an `env` that is in braces or an alias stays, with a next step (#10726), and so does one whose cut would leave a file that is not valid YAML or change another value, as when an alias reads its anchor (#10738); the root `.gitignore` lists `test-cpu.jsonl` after `test-results.xml`; job names stay, a `ci.yml` with another name keeps it, and a repo that has `check-and-test.yml` gets no change, with a next step when `ci.yml` is there too (#9902, #9896, #9906); after the rename, each line that still names `ci.yml`, in a file that neither Git nor Nx ignores (`.gitignore`, `.nxignore`), stays, and a next step for each file lists these lines, 20 files and 20 lines of each at most, with a last step that counts them all and gives the `git grep` command that lists them (#10036); a binary file, a path through a symbolic link, and a name in an encoded form, such as `workflows%2Fci.yml` or `ci\.yml`, are not listed                                                                                                                                                                                                                                                                                          |
| `use-dead-code-and-side-effect-flags`         | 0.8.745 | `"allowUnreachableCode": false`, `"allowUnusedLabels": false` and `"noUncheckedSideEffectImports": true` in the `compilerOptions` of the root `tsconfig.base.json` of a repo whose `nx.json` lists the three plugins of `init`, when a key is missing; a value that is there stays (the other value is logged), a `tsconfig.base.json` that Nx cannot parse is logged and left, and the file keeps its comments and formatting (#9839). After it, the repo's typecheck fails on code that never runs, on a label that nothing uses, and on an import for its side effects whose file or types do not exist: delete the code and the label, fix the path, and give a project that imports a stylesheet types that declare `*.css`, such as `vite/client`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `install-image-from-root-lockfile`            | 0.8.752 | in each project whose `Dockerfile` runs `prune-lockfile`, that file gets the stages `manifests`, `dependencies` and `build`, and the image takes its packages from `dependencies`, which installs them from the root lockfile; `prune-lockfile` leaves the build command and the `nx.targets` of the `package.json` (#10017). Every other line stays. A `Dockerfile` that lost one of the texts `node-app` wrote stays as a whole, and a next step names the edits to make by hand; one with no `prune-lockfile` gets no change; a `prune-lockfile` that another target names stays and is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `add-tool-output-dockerignore`                | 0.8.755 | the root `.dockerignore` that `node-app` or `prisma` wrote (it has the line `**/.sdk-it/.project-hash`) gets the lines `**/test-results.xml`, `**/test-cpu.jsonl`, `**/.evlog` and `**/*.tsbuildinfo` that are missing, so a test run or a log no longer makes the next image build start again at `COPY . .` (#9894); every other line stays, and a repo with no `.dockerignore`, or with one of its own, gets no change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `correct-strict-lint-findings`                | 0.8.759 | the lines of `node-app`, `auth` and `prisma` that the strict rules of `@zukhruf/eslint` refuse (#10109): `src/app.ts` mounts the route modules, those that a person added too, on `const api = new Hono()` and `app.route('/api', api)`; `src/server.ts` reads `process.env.PORT` with no fallback, when `src/env.ts` gives it the default; `src/app.test.ts` asserts each part of its condition by itself; `src/auth.cli.ts` gives `createPrisma` a placeholder; `prisma.config.ts` compares each URL with the empty string, so an empty variable still means not set. A file that is not as the generator wrote it stays, with a next step when it still has the refused construct                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `type-check-root-vitest-config`               | 0.8.759 | each root `vitest.config`, `vite.config`, `vitest.workspace` or `vitest.projects` with `.ts`, `.mts` or `.cts` that TypeScript finds neither in the root `tsconfig.json` nor in a tsconfig it reaches through references goes into the root `tsconfig.scripts.json` that `react-app` writes, and its reference comes first in the root `tsconfig.json`, so the root lint can parse the file (#8925, ADR 0022); a `tsconfig.scripts.json` that is there gets the file at the end of its `include`, and both files keep their comments. A workspace whose tsconfigs include the files already, that has no such file, or that does not register `@zukhruf/nx/lint`, gets no change; a file that the `exclude` of `tsconfig.scripts.json`, its own or one that it extends, names stays out, with a next step that names the reference too when the root `tsconfig.json` does not reach `tsconfig.scripts.json`; when one of these two files has a syntax error, or there is no root `tsconfig.json`, nothing is written and a next step says so                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `compare-dev-port-with-empty`                 | 0.8.761 | in each `vite.config.ts` that `react-app` wrote, `server.port` compares `PORT` with the empty string, where it used the variable as a condition that `strict-boolean-expressions` refuses (#10109); an empty `PORT` still means not set, and a port that a person put in place of 5173 stays; each other condition directly on `process.env.PORT`, such as `process.env.PORT && Number(process.env.PORT)`, stays, with a next step (#10725), but one on a variable that holds the value, and the argument of an assertion such as `assert(process.env.PORT)`, give none, because the migration reads the syntax of the file and not its types                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `delete-tested-tags-from-affected-range`      | 0.8.760 | each step of a workflow in `.github/workflows` that uses `affected-range@main` loses its empty input `tested-tags`, which the action no longer has, so a run no longer shows `Unexpected input(s)` for it (#8378, #10192); a `with` that has no other input goes too, and when that `with` is in braces, the comments inside the braces go with it; the paragraph of the comment directly above `tested-tags` goes with it, and so does a paragraph directly above `with` that names `tested-tags` (a bare `#` line separates two paragraphs), but a paragraph that names `workflow-id` or `last-successful-event` stays, and so do a comment above a step that starts with its `with` (`- with:`), a comment above `tested-tags` in braces beside other inputs, one between it and a comma on a line below it, and one above the `with` of a step in braces; the text `(tested-tags: '')` leaves the comment that `npm-release` wrote, once no step of the file keeps the input. Every other line stays, except one of two blank lines that meet where a `with` was, or a blank line left there at the end of the file; a key that followed the `with` or the input behind the dash of the step or a comma can move up to that place. An input with a value, or with an anchor on it or on its `with`, stays, and so does a step that reads its `uses`, its `with` or the input through an alias; a next step names the file and the line; a step at any other ref stays, because the action still has the input there, and a next step names its file, line and ref; a workflow that is not valid YAML stays, and a next step names it |
| `group-prisma-clients-and-quote-database`     | 0.8.776 | a workspace that ran `prisma` before gets the two texts that the generator writes now (#5541). In `.gitignore`, the line `<db package>/src/prisma` of each db package moves under the heading `# The Prisma clients that the generate targets write`, from under a heading that `init` wrote or from under none; under any other heading it stays, and a db package without the line gets none. In `compose.dev.yml`, `POSTGRES_DB` of the service `database` gets the quotes that the generator writes in that repo (single ones, or double ones where its Prettier asks for them), so YAML reads a name such as `null` as a string; every other byte stays, and so does a name that has quotes. A file that is not one valid YAML document, a service `database` that is missing or has another image than `postgres:18-alpine`, one with no plain `POSTGRES_DB` value in its environment map (no value, `~`, an alias, a list) and one that takes it from a variable get no edit, and a next step names the file and why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `prove-lint-and-typecheck-before-push`        | 0.8.798 | `'lint'` and `'typecheck'` first in the `targets` of the `new Build(…)` of `.husky/pre-push.ts` that runs `build` (a `Build` with no `targets` gets `['lint', 'typecheck', 'build']`), as `init` writes them now, so a bump that turns one of them red no longer reaches the remote (#8498, ADR 0033). A target that a `Build` of the hook names stays where it is; a `Build` whose targets are no array of strings, and a hook with no `Build` of `build`, stay, with a next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `name-docker-engine-api-types`                | 0.8.801 | in each TypeScript file, an import of `EngineApi` of `@zukhruf/docker`, under its name or an alias, becomes an import of the types that the file reads through it, and each `EngineApi.X` becomes `X` (`EngineApi.Volume` becomes `VolumeInspect`), because the package exports each type of the Engine API by its own name (#10138). A type whose name the file has already is imported as `ZukhrufX`. `docker.EngineApi.X` of a namespace import or an `import … = require(…)`, and `import(…).EngineApi.X`, lose the namespace in place. A re-export, an export or an import alias of a namespace import, an import of `EngineApi` inside `declare module`, `typeof EngineApi`, an import alias of it, a comment, a string and a Markdown or MDX file stay, and a next step names the file and the line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `drop-eslint-plugin-pins`                     | 0.8.803 | `@zukhruf/eslint` brings its plugins and parsers, so the root package.json loses the pins of them that nothing else in the repo needs (#3751, #7487, #10188). A pin stays, with a next step, when a file of the repo names the package in a string, or when a package that the repo has without `@zukhruf/eslint` requires it as a peer. `@eslint/js` stays beside `@nx/eslint-plugin`, whose presets load it. A project's package.json keeps what it declares. A next step names each pin there, but only when the root package.json has one too; `@eslint/js` beside `@nx/eslint-plugin` counts in neither. In a repo with no package-lock.json, a next step says that the peers were not checked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `fix-new-eslint-reports`                      | 0.8.813 | fixes what four new rules of `@zukhruf/eslint` report in a repo whose root package.json declares it (#11279). The fixers of the installed rules delete each region marker and make `main()` at the end of a module `await main()`, with a `try` and a `catch` in place of `.catch(…)`. Each rule has the files that its preset gives it, so an `HTTPException` in a test file is not named. In TypeScript, `const stopping = new AbortController()` at the top level, which only listeners for SIGINT, SIGTERM or SIGHUP abort, becomes `const stopping = new Shutdown()` of `@zukhruf/shutdown`, one for a file; the listeners go, and the package.json of the project gets the package. A next step names the file and the line of each new catch block that reads a member of the error, and of what stays: a `main()` with no safe fix, a listener of another shape, also each one in JavaScript, and each `HTTPException` with no cause. Files in `dist`, `node_modules` and `generated`, declaration files, a file whose first comment says that a tool wrote it, and what Git ignores stay. A repo that has not installed a version with the rules gets one next step                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `open-opentelemetry-api-range`                | 0.8.817 | no exact version of `@opentelemetry/api` in a host (#9833, [ADR 0042](./docs/adr/0042-node-app-writes-an-opentelemetry-start-and-node-loads-env-and-instrumentation-before-the-server.md)): in each package.json of the workspace, `1.9.1` becomes `^1.9.1`, and an entry with a version in the root `overrides` goes; a range stays; an override inside another package, or one that names no version, stays, all in one next step; each change logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `start-backends-with-opentelemetry`           | 0.8.817 | in each backend that `node-app` wrote, the OpenTelemetry start that 0.8.840 wrote (`send-backend-logs-over-otlp` then moves the log and the stop) (#9833, [ADR 0042](./docs/adr/0042-node-app-writes-an-opentelemetry-start-and-node-loads-env-and-instrumentation-before-the-server.md)), all of it or nothing: `src/instrumentation.ts`; `node --import` of `env.ts` and `instrumentation.ts` in `src/server.ts`, the `CMD` of the `Dockerfile` and `src/testing/server.ts`; the lines of `src/app.ts`, `src/logging.ts`, `src/env.ts` and `src/startup.ts`; the entries and `splitting` of an esbuild `build`; `OTEL_LOG_LEVEL=warn` in `serve` and in the image; the four packages, where a version that is there stays; `protobufjs: false` in the root `allowScripts`; the two commented lines in `.env.example` and `.env`. A backend with a `src/instrumentation.ts` of its own stays, with one next step. A backend with a file that lost the lines of `node-app` stays too, with a next step for each such file and one that names the start command. A changed test harness is only a next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `move-backends-to-newest-hono-and-evlog`      | 0.8.818 | in each backend that `node-app` wrote, a declared `hono`, `evlog` or `@hono/node-server` below the pin of `node-app` (5.0.6, 2.41.0 and 2.2.0) at that pin, in its section and never down, because `node-app` pins `evlog` and `@hono/node-server` in the backend alone and `move-peers-in-project-manifests` moves only what the root declares; a value that names no version, such as `workspace:*`, stays; logs each move and the npm install it needs (#9833)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `move-test-collection-to-capricious`          | 0.8.828 | the test collection of `@zukhruf/evals/ranking` is in `@capricious/collections` (#11270). In each TypeScript and JavaScript file, an import or a re-export of the 20 moved names (`TestCollection`, `Corpus`, `Topics`, the layouts, the pools and their types) names `@capricious/collections`, and one that also has names that stay is split; `HfDatasetLayout` becomes `MtebLayout` and `HfDatasetSplitOptions` becomes `MtebSplitOptions`, with each use in the file; where the file has the new name already, the import keeps the old one (`MtebLayout as HfDatasetLayout`) and no use changes. In each package.json, a `@capricious/*` pin below 0.1.104 rises to it in its own style, except that of a package that the workspace holds itself, and the nearest one that declares a package of capricious gets `@capricious/collections` where a file imports a moved name. A next step names each change and what stays: a use whose names it cannot follow (a namespace import, `import()`, `export *`, a string that names the module), each read of a renamed name as a member of the module, each `new RelevanceEvaluator(…)` in a file that imports `TestCollection`, a comment that a split import loses, a range that it cannot raise, and a package.json that needs `@capricious/collections` and has no range that fits it. It cannot see an import that a test assembles at run time inside a program string (`.replace`, concatenation): run the whole test suite after it                                                                                                                                          |
| `rename-query-format-to-row-format`           | 0.8.831 | `QueryFormat` of `@capricious/collections` is `RowFormat` from 0.1.105, with no alias (#11571). In each TypeScript and JavaScript file, an import of it takes the new name with each use in the file; where the file has the new name already, the import keeps the old one (`RowFormat as QueryFormat`) and no use changes; an alias stays, a re-export keeps the name that the file exported, and a read through a namespace, an `import()` or a type `import()`, and an augmentation of the module, takes the new name. In each package.json, a `@capricious/*` pin below 0.1.105 rises to it in its own style, except that of a package that the workspace holds itself. A next step names each change and what stays: an `export *`, a `require()` that the rename cannot follow, a cast, a computed key, the whole module exported or passed on, a string that names the module, code in a string or a comment, a `declare module` block that keeps the old name, a reference directive, a range that it cannot raise, and a peer or optional range that does not admit 0.1.105. A host's own class that implements `Layout` must add `columns(): FormatColumns`, and tsc names each such class. The table of moved names in the README of `@zukhruf/evals` and its ranking ADR 0030 name `QueryFormat` on purpose, since they describe the move of 0.8.828                                                                                                                                                                                                                                                                        |
| `run-backends-in-compose`                     | 0.8.841 | each backend that `node-app` wrote gets [its service in `compose.yml`](#the-service-of-a-backend) (#11645, [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)). A service with the name of the backend's folder stays, with a next step when it builds the `Dockerfile` of another app, and so do the values, keys and comments of the rest. A root `compose.yaml`, `docker-compose.yml` or `docker-compose.yaml`, or a `compose.yml` that the migration cannot edit, stays, with a next step for each backend. A backend with no `Dockerfile`, or with no line `PORT=<number>` in its `.env.example`, gets no service and one next step. With `--bundler=none`, the `Dockerfile` copies `src` with `--chown=1000:1000`, because Compose watch deletes a file as the user of the container; one that lost the lines of `node-app` stays, with a next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `send-backend-logs-over-otlp`                 | 0.8.842 | each backend that `node-app` wrote sends its logs by OTLP and writes no log file (#11629, [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)): in `src/logging.ts` a `RemoteSink` takes the place of the `FileSink` of `LOG_DIR`; `src/instrumentation.ts` gives the spans the resource of the logs; the stop in `src/server.ts` sends the spans and then the logs, each for at most 3 s (#11497); `@zukhruf/async` and `@opentelemetry/semantic-conventions` come into its `dependencies` where they are missing; a `src/logging.ts` of 0.8.639 to 0.8.730 also gets the listener for the warnings of the process, with `NODE_NO_WARNINGS=1` in `serve` and in the image; `src/env.ts` refuses `grpc` as `OTEL_EXPORTER_OTLP_PROTOCOL`; `LOG_DIR` leaves `src/env.ts`, `.env.example` and `.env`. A `src/logging.ts` that lost the lines of `node-app`, or that uses the file sink elsewhere, keeps the whole backend as it is, with one next step. Each other file that lost its lines stays, with a next step of its own. The `**/.evlog` line of `.dockerignore` stays, because old log files can still be on the disk                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `serve-backends-in-compose`                   | 0.8.843 | `serve` of each backend that `node-app` wrote runs [the app in the stack](#serve-a-backend-in-the-stack) (#11645, [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)): its service in `compose.yml` gets `command` and `develop.watch`, and its `build` moves to a part that it extends while `<NAME>_IMAGE` is empty; the `Dockerfile` of `--bundler=esbuild` gets the stage `watch`, and the app the target `build-deps` when it lacks it; the root `.env.example` and `.env` get the switches that they lack; `^build` leaves the `dependsOn` of `serve`; the comments of the app's `.env.example`, `.env` and `src/app.ts` say what `serve` does now; `src/env.ts` refuses `grpc` as `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`. A `serve`, a service, a `build` target or a stage `build` that `node-app` did not write, or an `.env.example` with no line `PORT=<number>`, keeps `serve` on the host, with one next step. The targets `docker:build` and `docker:run` go (#11581), and the comments of the `Dockerfile` that name `docker:build`, when a service of `compose.yml` builds the image; else they stay, and so does a target that a person changed, each with a next step                                                                                                                                                                                                                                                                                                                                                                                 |
| `move-local-postgres-to-compose`              | 0.8.843 | the Postgres of `compose.dev.yml` becomes [the service `database` of `compose.yml`](#the-services-of-the-database), with `migrate` beside it (#11645, [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)). The volume keeps its name, so the data stays. The port goes to `DATABASE_PORT` of the root `.env.example` and `.env`, `up` and `down` of each db package name `compose.yml`, and the service of each backend that imports the package gets `depends_on` and a `CONNECTION_STRING` that names the service. `compose.dev.yml` goes, or keeps its other services; a file that still names it is in a next step. Nothing changes, with one next step, when prisma did not write the service or its comments, when another service of the file needs it, when a person gave a name to the project or to the volume, when `compose.yml` has a name, a service `database`, or a volume `database` that has keys of its own or that another service mounts, or cannot get the services, or when a target names the file in another way. Until you take that step, `serve` of a backend cannot reach its database. Corrected in 0.8.844: the form of 0.8.843 dropped a name of the project or of the volume, so the stack started on a new and empty volume (the old one is still in `docker volume ls`), and its next step left the db package with no `up`                                                                                                                                                                                                      |
| `add-local-telemetry`                         | 0.8.844 | [the local telemetry](#read-the-local-telemetry) in `compose.yml`, its switches in the root `.env.example` and `.env`, and its server in `.mcp.json` (#11629, [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md), decision 9). The service of each backend whose `serve` runs in the stack starts it, and `OTEL_EXPORTER_OTLP_ENDPOINT` in the `.env.example` and `.env` of the backend names the collector; an endpoint that is there stays. A backend whose `serve` runs on the host, a service that is not as `node-app` wrote it, a `compose.yml` that cannot be edited or has a volume `telemetry-clickhouse` of yours, and an `.mcp.json` that is not JSON stay, each with one next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `complete-database-in-compose`                | 0.8.844 | three corrections of [the services of the database](#the-services-of-the-database) (#11645, [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md), decision 10): `up` of each db package gives Compose `DATABASE_PORT`, the port of its own URL; the `CONNECTION_STRING` of a backend in `compose.yml` becomes the default of `<NAME>_CONNECTION_STRING`; and `migrate` is a required dependency when `MIGRATE_REQUIRED` is `true`. A value that a person changed stays. A backend whose container gets a `CONNECTION_STRING` on `127.0.0.1`, with no service `database`, gets one next step: the steps of `move-local-postgres-to-compose` while `compose.dev.yml` is there, else the `prisma` command. A root `.env` whose `DATABASE_PORT` is not the port of `up` gets one too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `run-production-from-compose`                 | 0.8.846 | what production needs in `compose.yml` (#11645, [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md), decisions 6, 10 and 11): `pull_policy`, `restart` and the log limits in `<name>-build-off` of [each backend](#the-service-of-a-backend), `pull_policy` and the log limits in `migrate-build-off`, and the log limits in `database`; and in each `CONNECTION_STRING` the password of `POSTGRES_PASSWORD`, which a backend and `migrate` now have with an image too. A `database` or a part that is not as 0.8.844 wrote it, or a part of an image that is gone, stays so, with one next step that has the keys. A backend with no service as `node-app` writes it gets one too. A `CONNECTION_STRING` of `<name>-build` or `migrate-build` that is not the one of 0.8.844, or that has an anchor, stays; its part of an image then gets no URL, and one next step asks for the same URL in both. An environment that runs `compose.yml` from an image and gives it `CONNECTION_STRING` changes: the new URL of the part wins over the env file, so it must set `<NAME>_CONNECTION_STRING` and `MIGRATE_CONNECTION_STRING`, which one next step says. `infra/compose.dokploy.yml` and `main.tf` stay, so a production that runs that file does not change                                                                                                                                                                                                                                                                                                         |

## release

The release block of `nx.json` was the same in zukhruf, elt, deepagents and sdk-it. The file `@zukhruf/nx/release.json` gives that block one time, and `nx.json` extends it (#4677, commit 001377af):

```json
{
  "extends": "@zukhruf/nx/release.json"
}
```

Nx's `extends` is a shallow merge (commit 001377af). A `release` key in the `nx.json` of the workspace replaces the whole block of the file, and a `pluginsConfig` key replaces the `pluginsConfig` of the file.

The `release` block has these fields:

| Field                                      | Value                                              | What it does                                                                                                                                                                                     |
| ------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `projects`                                 | `["tag:npm:public"]`                               | Releases only the projects with the tag `npm:public`.                                                                                                                                            |
| `conventionalCommits.types.refactor`       | `{ "semverBump": "patch" }`                        | A `refactor` commit makes a patch version.                                                                                                                                                       |
| `conventionalCommits.types.perf`           | `{ "semverBump": "patch" }`                        | A `perf` commit makes a patch version (#4677).                                                                                                                                                   |
| `changelog.workspaceChangelog.file`        | `false`                                            | Writes no changelog file for the workspace.                                                                                                                                                      |
| `version.preVersionCommand`                | `nx run-many -t build --projects=tag:npm:public`   | Builds the released projects before Nx writes the versions.                                                                                                                                      |
| `version.conventionalCommits`              | `true`                                             | Takes the next version from the conventional commits.                                                                                                                                            |
| `version.preserveMatchingDependencyRanges` | `false`                                            | Writes the new version into each dependency range, also into a range that matches it.                                                                                                            |
| `version.fallbackCurrentVersionResolver`   | `"disk"`                                           | When no `release/<version>` tag exists yet, as at a new repo's first release, takes the current version from each package.json in place of failing (#8035). A repo with tags keeps reading them. |
| `version.git`                              | `{ "commit": false, "tag": false, "push": false }` | Writes the versions into the checkout only: no commit, no tag and no push. The release job tags the pushed commit through the GitHub API (root ADR 0008).                                        |
| `releaseTag.pattern`                       | `release/{version}`                                | Names each tag `release/<version>`, such as `release/0.8.40`.                                                                                                                                    |

The file also sets `pluginsConfig["@nx/js"].projectsAffectedByDependencyUpdates` to `"auto"` (#9654). A change of `package-lock.json` then touches only the projects that depend on a changed npm package. With the default of Nx, `"all"`, it touches every project, so a `feat` commit that only added a private package released every public package.

Do not set `affected.legacy: true` in a workspace that extends the file. The Nx 24 migration `enable-legacy-affected` writes that key, so remove it. With both settings, `nx affected` misses the tests of most projects when only a tool such as eslint changes ([ADR 0031](./docs/adr/0031-the-npm-release-generator-writes-the-ci-and-the-npm-release-of-a-library-repo.md)).

zukhruf ([nx.json](../../nx.json)), deepagents and tokenshare (through the npm-release generator, tokenshare 09498ff) extend the file. Their release workflows run zukhruf's `nx-release-version` action, which passes the same git switches, and the `preVersionCommand` builds the `tag:npm:public` packages before the versions change; zukhruf's `release-tag` action then makes the tag `release/<version>` on the pushed commit (root ADR 0008, #4985).

## generators

The root files of a workspace are the same in each repo: `package.json`, `nx.json`, the tsconfig files, `.npmrc`, the Git hooks and more (see [monorepo standard](#monorepo-standard)). factory writes them with the `workspace` generator of its private package `@factory/foundation`. Other repos copy them by hand: 3 to 7 copies of each file. meddit is the third repo that starts from the standard, so the generator moves here (#3259).

The package gives two Nx generators:

- `preset` starts a repo. `create-nx-workspace` runs it.
- `init` adds the root files of the standard to an Nx workspace. It is safe to run again. `nx add @zukhruf/nx` runs it.

The generators write only the root files that each repo needs. The wiring of one kind of app (Hono, React, Vite, Tailwind, Vitest) comes from the app generators `node-app`, `react-app`, `pair` and `ui-package` (#3338).

### Start a repo in a new folder

```sh
npx create-nx-workspace@latest <name> --preset=@zukhruf/nx --pm=npm --nxCloud=skip --aiAgents=none --license=MIT --copyrightHolder=<holder> --repository=https://github.com/<owner>/<repo>
```

The name is the folder name, and the scope of the workspace. `acme` gives the folder `acme` and the root package `@acme/source`.

### Start a repo in an empty Git repo

Give `.` as the name, in the folder of the repo:

```sh
cd ~/Desktop/mo/meddit
npx create-nx-workspace@latest . --preset=@zukhruf/nx --pm=npm --nxCloud=skip --aiAgents=none --license=MIT --copyrightHolder=<holder> --repository=https://github.com/<owner>/<repo>
```

This is the path for meddit, which has only `.git`. Nx 24 supports it, and no step deletes the folder or `.git`:

- `.` gives the name of the current folder, and the parent folder as the working folder (`create-nx-workspace/dist/bin/create-nx-workspace.js:612-617`, 24.0.6). The folder must exist, so the "directory exists" check does not apply (`:646-660`).
- `nx new` then gets `skipEmptyDirCheck`, so it writes into a folder that is not empty (`create-nx-workspace/dist/src/create-empty-workspace.js:31-37`; the check is at `@nx/workspace/dist/src/generators/new/new.js:68-73`).
- An Nx generator writes files through a `Tree`. It never removes a folder that it did not write, so `.git` stays.
- In a folder that is already a Git work tree, create-nx-workspace runs no `git init`, no `git add` and no commit (`create-nx-workspace/dist/src/utils/git/git.js:141-149`). The first commit is yours.

A smoke test on 2026-11-18 ran this command with the `@zukhruf/nx` preset in a folder with only `git init` (see [Test the preset](#test-the-preset)). The folder and `.git` stayed, `git log` showed no commit, `git status` showed each file as new, `core.hooksPath` was `.husky`, and the first commit passed the hooks. The preset `npm` behaves differently: create-nx-workspace maps it to the template flow for an agent (`bin/create-nx-workspace.js:362-380`), and that flow amends the README and can leave an `error.log` (`create-workspace.js:269-288`).

Two other seams do not work for an empty repo:

- `nx g @zukhruf/nx:init` needs a workspace. With no `nx.json`, Nx prints "The current directory isn't part of an Nx workspace" and stops with exit code 1 (`nx/dist/bin/nx.js:63`, `:108-110`, `:151-167`).
- `nx init` in a folder with no `package.json` sets up Nx for a repo that is not JavaScript: a `.nx/installation` folder and an `nx` wrapper script (`nx/dist/src/command-line/init/init-v2.js:137-141`). That is not an npm workspace.

The flags:

| Flag              | Why                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--pm=npm`        | The standard uses npm workspaces only. The preset stops with an error for another package manager.                                                                                                                            |
| `--nxCloud=skip`  | No repo uses Nx Cloud.                                                                                                                                                                                                        |
| `--aiAgents=none` | Without it, create-nx-workspace detects the agent and writes `AGENTS.md`, `CLAUDE.md`, `.claude/settings.json` and more before the preset runs (`@nx/workspace/dist/src/generators/new/generate-workspace-files.js:146-153`). |

`--license` (`MIT` or `Apache-2.0`) and `--copyrightHolder` are required: the preset picks no license (ADR 0029). `--repository`, the GitHub URL of the repo (`https://github.com/<owner>/<repo>`), is required: each public library copies it, and no file of a new workspace holds it ([ADR 0032](./docs/adr/0032-the-preset-asks-for-the-repository-and-init-writes-it.md)). Add `--agentsMayPush` in a repo whose agents may commit and push without asking.

In a terminal, create-nx-workspace asks you to trust the third-party preset. An agent or CI run does not ask (`create-nx-workspace/dist/src/internal-utils/prompts.js:194-208`).

### What create-nx-workspace runs

For a preset from npm, create-nx-workspace runs these steps in order:

1. It installs `nx` and `@nx/workspace` at its own version in a temporary folder (`create-nx-workspace/dist/src/create-sandbox.js:18-29`).
2. It runs `nx new` there. `nx new` writes `package.json`, `nx.json`, `.gitignore`, `.editorconfig`, `.vscode/extensions.json` and `README.md`, adds `@zukhruf/nx` to `dependencies`, and runs `npm install` (`@nx/workspace/dist/src/generators/new/new.js:12-35`, `generate-workspace-files.js:119-176`, `generate-preset.js:271-276`). The root `package.json` gets `nx` and `@nx/workspace` at the version of create-nx-workspace, and a `packageManager` key (`generate-workspace-files.js:132-135`).
3. It runs `nx g @zukhruf/nx:preset` in the new folder, with the options of the command line (`create-nx-workspace/dist/src/create-preset.js:8-38`).
4. It runs `nx format --all` when the workspace has a formatter (`create-nx-workspace/dist/src/create-workspace.js:158-196`).
5. It runs `git init` and the first commit, but only when the folder is not a Git work tree (step 4 of the list above).

`NX_SKIP_FORMAT=true` is set from step 2 to step 3 (`create-workspace.js:36-41`), so the `formatFiles` of the preset does nothing there (`@nx/devkit/dist/src/generators/format-files.js:40-44`). Step 4 formats all the files with the `.prettierrc` that the preset wrote.

### Add the standard to an Nx workspace

```sh
npx nx add @zukhruf/nx
```

`nx add` installs the package and runs its `init` generator (`nx/dist/src/command-line/init/configure-plugins.js:61-87`, 24.0.6). When the package is already installed, run the generator itself:

```sh
npx nx g @zukhruf/nx:init
```

Run it in a workspace that has `nx.json` and `@zukhruf/nx`. It writes each missing root file and each missing key. It keeps what is there. A second run changes nothing.

### The local cache cap

Nx keeps the results of cached tasks in a local cache, one folder for each repo under `~/.nx`. `init` caps that cache with `"maxCacheSize": "1GB"` in `nx.json`. A cap that is there stays. The `add-max-cache-size` migration adds the cap to a repo that ran `init` before.

- Nx trims old results after each run until the cache is under the cap. With no cap, Nx uses a share of the disk, so it trims nothing before the disk is full.
- Every test target is cached ([ADR 0023](./docs/adr/0023-the-test-target-is-cached-keyed-by-node-platform-cpu-and-docker-engine.md)), so each test run adds results.
- 1 GB holds the results that a day of work reads back in each own repo (#6692).
- Nx counts the size it recorded for each result, not the size on disk. A folder on disk is about twice the cap.
- To change the cap, set another value in `nx.json`, for example `"2GB"`. The variable `NX_MAX_CACHE_SIZE` wins over `nx.json` for one run.

See [ADR 0024](./docs/adr/0024-the-local-nx-cache-is-capped-at-1-gb.md).

### The shared remote cache in CI

CI reads and writes the results of Nx tasks in a shared [self-hosted remote cache](https://nx.dev/docs/kb/self-hosted-caching), the service of ezzabuzaid/nx-cache ([root ADR 0014](../../docs/adr/0014-ci-reads-and-writes-the-shared-self-hosted-nx-cache-and-only-main-writes.md)). Each job of `check-and-test.yml` that runs Nx tasks has two parts:

```yaml
jobs:
  check-and-test:
    environment:
      name: ${{ github.event_name == 'push' && 'nx-cache' || '' }}
      deployment: false
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with:
          nx-cache-server: ${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}
          nx-cache-token: ${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}
```

- On a push, the job names the `nx-cache` environment. Its secret is the read-write token, and only `main` may use the environment. Every other run reads with the read-only repo secret of the same name. Nx ignores a write that gets 403.
- `setup-workspace` gives Nx the URL and the token only when `GET <url>/ready` answers. Nx 24.0.6 fails the whole run when a read from the remote cache fails, so a job that starts while the server is down runs with no cache and a warning.
- The dokploy and npm-release generators write this wiring in their `check-and-test.yml`. The `add-nx-remote-cache` migration adds it to a repo that has a `ci.yml`. A repo that has no `nx-cache` environment gets an empty one from GitHub on its first push after the migration.
- A test result crosses only to a run on the same platform and CPU type ([ADR 0023](./docs/adr/0023-the-test-target-is-cached-keyed-by-node-platform-cpu-and-docker-engine.md)).

See [ADR 0025](./docs/adr/0025-a-migration-and-the-dokploy-template-wire-ci-to-the-shared-nx-remote-cache.md).

### Signature of the generators

```jsonc
// packages/nx/generators.json, named by "generators" in package.json
{
  "generators": {
    "preset": {
      "implementation": "./dist/generators/preset/generator.js",
      "schema": "./src/generators/preset/schema.json",
      "description": "Start a repo of the monorepo standard. create-nx-workspace runs it.",
    },
    "init": {
      "implementation": "./dist/generators/init/generator.js",
      "schema": "./src/generators/init/schema.json",
      "description": "Add the root files of the monorepo standard. Safe to run again.",
    },
  },
}
```

```ts
// @zukhruf/nx:preset
interface PresetOptions {
  name: string; // the folder name, from create-nx-workspace
  packageManager?: string; // anything other than 'npm' is an error
  license: 'MIT' | 'Apache-2.0'; // no default (ADR 0029)
  copyrightHolder: string; // on the copyright line of the LICENSE
  repository: string; // https://github.com/<owner>/<repo>, no default (ADR 0032)
  agentsMayPush?: boolean; // default false
}

// @zukhruf/nx:init
type InitOptions = {
  agentsMayPush?: boolean; // default false
  repository?: string; // https://github.com/<owner>/<repo>
} & (
  | { license: 'MIT' | 'Apache-2.0'; copyrightHolder: string }
  | { license?: undefined; copyrightHolder?: undefined }
);
```

- The schema of `preset` does not set `additionalProperties: false`. create-nx-workspace passes each option of its command line to the preset, for example `preset`, `defaultBase`, `workspaces` and `aiAgents` (`create-preset.js:9-17`). Nx stops with "'x' is not found in schema" only when the schema sets `additionalProperties: false` (`nx/dist/src/utils/params.js:175-185`). The preset reads `name`, `packageManager`, `license`, `copyrightHolder`, `repository` and `agentsMayPush`, and ignores the others.
- `package.json` gets `"generators": "./generators.json"`, and `files` adds `generators.json` and `src/generators/*/schema.json`. `tsc` builds only `.ts` files, so the content of each file that a generator writes is a string in a `.ts` module, not a file in a `files/` folder. Then `dist` has it, and no build step copies assets.
- `init` takes only the license, the repository and the push switch, the three facts of a repo that no file of the workspace holds ([ADR 0029](./docs/adr/0029-the-preset-asks-for-the-license-and-its-holder-and-init-writes-the-push-switch-only-when-asked.md), [ADR 0032](./docs/adr/0032-the-preset-asks-for-the-repository-and-init-writes-it.md)). `license` and `copyrightHolder` come together or not at all; one alone is an error. The workspace scope comes from the root package name (see [The workspace scope](#the-workspace-scope)). Each difference between the copies is the wiring of one kind of app, and the app generators own it.

### What the generators write

`init` writes a file in one of three ways:

- **Create**: it writes the file only when it is missing, and never changes it later.
- **Add lines**: it adds each missing line, and never removes or reorders a line. A line `dir/` is not missing when the file has `dir` (#7720).
- **Merge keys**: it sets the keys that the standard owns, and keeps the other keys.

`preset` runs just after `nx new`, so it knows that each file in the folder came from `nx new`. It replaces 4 files of `nx new` with the files of the standard, and it cleans `package.json`. It deletes `apps/.gitkeep` and `libs/.gitkeep`, which `nx g` writes into the `Tree` before it calls a generator named `preset` (`nx/dist/src/command-line/generate/generate.js:250-253`). Then it runs `init`.

| File                                                   | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `init`     | `preset`                                                                                                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                                         | `private: true`, `type: "module"`, `workspaces: ["apps/*", "packages/*", "tools/*"]` when missing, `scripts.prepare: "git config core.hooksPath .husky \|\| exit 0"` when missing, the root `devDependencies` (see [Versions](#versions-that-the-generators-write)), `allowScripts` for the packages it installs, with `repository`: `repository: { type: "git", url }` when missing (ADR 0032)                                                                                                                                                                                                                                                                          | merge keys | also deletes `packageManager`, the empty `dependencies` and `@nx/workspace`; moves `@zukhruf/nx` from `dependencies` to `devDependencies`; `name` stays `@<name>/source`; gets `repository`, which it requires |
| `nx.json`                                              | `analytics: false`; `tui.enabled: false`; `namedInputs` `default`, `production` (with `{ "env": "NODE_ENV" }`, without the ESLint config, the tests, the test tsconfigs and the documentation: the project root's `README.md`, `CONTEXT.md`, `CHANGELOG.md` and `docs/**`) and `sharedGlobals` (the root ESLint config, `tsconfig.base.json`); `plugins` in this order: `@nx/js/typescript`, `@nx/eslint/plugin`, `@zukhruf/nx/lint`, `@zukhruf/nx/format`, `@zukhruf/nx/test`, `@zukhruf/nx/api-report`, `@zukhruf/nx/dataset`; `targetDefaults` below; `sync.applyChanges: true`; `maxCacheSize: "1GB"` when missing (see [The local cache cap](#the-local-cache-cap)) | merge keys | —                                                                                                                                                                                                              |
| `tsconfig.base.json`                                   | the base for bundled apps (`moduleResolution: "Bundler"`, `strict`, `verbatimModuleSyntax`, `erasableSyntaxOnly`), with `noUncheckedIndexedAccess`, `noUncheckedSideEffectImports`, `noUnusedLocals` and `noUnusedParameters`, and with `allowUnreachableCode` and `allowUnusedLabels` off; `tsconfigBase` in [`files.ts`](./src/generators/init/files.ts)                                                                                                                                                                                                                                                                                                               | create     | —                                                                                                                                                                                                              |
| `tsconfig.json`                                        | the solution file: `extends` the base, `files: []`, `references` to `./.husky`; `nx sync` writes the other references                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | create     | —                                                                                                                                                                                                              |
| `.npmrc`                                               | `legacy-peer-deps=false`, `save-exact=true`, `strict-allow-scripts=true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | add lines  | —                                                                                                                                                                                                              |
| `.nvmrc`                                               | `lts/*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | create     | —                                                                                                                                                                                                              |
| `.gitattributes`                                       | `* text=auto eol=lf`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | create     | —                                                                                                                                                                                                              |
| `.editorconfig`                                        | utf-8, lf, a final newline, 2 spaces, trim trailing whitespace except in `*.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | create     | replaces the file of `nx new`                                                                                                                                                                                  |
| `.gitignore`                                           | `gitignore` in [`files.ts`](./src/generators/init/files.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | add lines  | replaces the file of `nx new`                                                                                                                                                                                  |
| `.prettierrc`                                          | single quotes, the sort-imports plugin, `importOrder` with `./env` and `./startup` first and `^@<scope>/(.*)$`, `importOrderSideEffects: false`, so a side-effect import such as `import './instrument.ts'` stays where it is and the modules run in the order the file gives (#7213), and no Tailwind plugin                                                                                                                                                                                                                                                                                                                                                            | create     | —                                                                                                                                                                                                              |
| `.prettierignore`                                      | `prettierignore` in [`files.ts`](./src/generators/init/files.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | add lines  | —                                                                                                                                                                                                              |
| `eslint.config.mjs`                                    | `flat/base`, `flat/typescript` and `flat/javascript` of `@nx/eslint-plugin`; the build-output `ignores`; `@nx/enforce-module-boundaries`; the `base`, `tests`, `diagnostics`, `env`, `nx-project-json` and `github-actions` configs of `@zukhruf/eslint`; `manifest.configs.recommended`; Modern Node for the config files and `.husky/*.ts`; no `allowDefaultProject`: a tsconfig includes each `.ts` file                                                                                                                                                                                                                                                              | create     | —                                                                                                                                                                                                              |
| `.husky/pre-commit.ts`, `pre-push.ts`, `commit-msg.ts` | `Sync`, `Format`, `NoNumericPins`, `NpmrcPolicy`, `LockfileSync`, `OneRuntimeCopy`, `InstallScriptsReviewed`, `DockerfileInstallsFromLockfile` and `DependencyChecks` on pre-commit, `MergeUpstream`, `NewestRelease({ scopes: ['@zukhruf'] })` then `Build` of `lint`, `typecheck` (#8498), `build` and `api-report` with `NODE_ENV=production` on pre-push, `NxReleaseScope`, `NoBreakingChange`, `NoAttributionTrailer` (ADR 0033), `ReleaseType`, `FixTest` and `ConsumerItems` (ADR 0034) on commit-msg; mode `755`                                                                                                                                                 | create     | —                                                                                                                                                                                                              |
| `.husky/pre-commit`, `pre-push`, `commit-msg`          | a link to the `.ts` file of the same name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | create     | —                                                                                                                                                                                                              |
| `.husky/project.json`, `.husky/tsconfig.json`          | the Nx project `hooks`, so its `typecheck` and `lint` read the hooks; the tsconfig includes `*.ts` and writes to `out-tsc`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | create     | —                                                                                                                                                                                                              |
| `.vscode/settings.json`                                | file nesting, watcher and search excludes for `node_modules`, `.nx`, `tmp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | create     | —                                                                                                                                                                                                              |
| `.vscode/extensions.json`                              | `nrwl.angular-console`, `esbenp.prettier-vscode`, `dbaeumer.vscode-eslint`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | create     | replaces the file of `nx new`                                                                                                                                                                                  |
| `AGENTS.md`, `CLAUDE.md`                               | `AGENTS.md` holds the commands of the agent workflow; `CLAUDE.md` is one line, `@AGENTS.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | create     | —                                                                                                                                                                                                              |
| `LICENSE`                                              | with `license` and `copyrightHolder`: the MIT or Apache-2.0 text with the current UTC year and the holder; `package.json` gets `license` (ADR 0029)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | create     | gets `license` and `copyrightHolder`, which it requires                                                                                                                                                        |
| `.claude/settings.json`                                | with `agentsMayPush`: `env.SHARED_CHECKOUT: "1"` and `Bash(git commit:*)`, `Bash(git push:*)` in `permissions.allow`; nothing without it (ADR 0029)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | merge keys | passes `agentsMayPush`                                                                                                                                                                                         |
| `README.md`                                            | `# <name>` and a link to `AGENTS.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | —          | replaces the file of `nx new`                                                                                                                                                                                  |

The `targetDefaults` that `init` writes:

| Target                                      | Default                                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typecheck`                                 | `dependsOn: ["lint", "format:check", "..."]`; `"..."` keeps the `^typecheck` of `@nx/js/typescript`                                                                       |
| `dev`, `serve`, `preview`, `serve-static`   | `continuous: false`; Nx reports a continuous task that no task depends on as a success, whatever its exit code                                                            |
| `typecheck`, `build`, `test`, `lint`, `dev` | `dependsOn` gets `"generate"`, `"^sdk"` and `"..."`, and `lint` also `"^build"`: a task that reads generated code runs its generator first (ADR 0019)                     |
| `typecheck`, `build`, `lint`                | `inputs` gets `"..."` and `{ "dependentTasksOutputFiles": "**/*.ts" }`: Nx hashes no gitignored file, so the task hashes the generated code as an output of the generator |
| `test`, `serve`                             | `options.env.NODE_ENV: "production"` (ADR 0016); a `NODE_ENV` that is there stays, and a project target with its own `options.env` replaces it                            |

It writes no `format` or `format:check` default, and no `lint` or `test` default but the entries above. The `format`, `lint` and `test` areas give those targets, and a default with more would replace them (see the sections above). Not `build`: the build of a bundled backend runs the `@nx/esbuild` executor, whose schema may refuse an `env` option.

### What only an app generator writes

A root file holds no wiring of one kind of app. A pattern that matches no file is not wiring: the root `.gitignore`, `.prettierignore` and ESLint `ignores` keep `.sdk-it` and the Vite timestamp files, and the first two `importOrder` entries (`./env`, `./startup`) stay in `.prettierrc`.

| Wiring                                                                                                                                                                                                                                                                                                            | Generator                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `@nx/node`; with `--bundler=esbuild`, `@nx/esbuild` and the `@nx/esbuild:esbuild` target default; `generators["@nx/node"]`; `@nx/js/node` in `plugins` (#9834)                                                                                                                                                    | `node-app` (#3338)           |
| `!{projectRoot}/sdk-it.config.*` and `!{projectRoot}/openapi.ts` in `production`; with `--bundler=esbuild`, the rule of `init` in the `@nx/esbuild:esbuild` default (ADR 0019)                                                                                                                                    | `node-app` (#3338)           |
| the `hono` config of `@zukhruf/eslint` and the `env` settings, in the project's own `eslint.config.mjs`                                                                                                                                                                                                           | `node-app` (#3338)           |
| `Dockerfile`, `.dockerignore`, the app's service and [the local telemetry](#read-the-local-telemetry) in the root `compose.yml`, their switches in the root `.env.example` and `.env`, and the server `telemetry` in the root `.mcp.json` (ADR 0043); with `--bundler=esbuild`, `esbuild: true` in `allowScripts` | `node-app` (#3338)           |
| `@nx/react`, `@nx/vite`, `@nx/vitest`, Vite, Vitest, Testing Library, happy-dom; `generators["@nx/react"]`                                                                                                                                                                                                        | `react-app` (#3338)          |
| `@zukhruf/eslint/react`, the `react-router` config and the `@zukhruf/eslint/tailwind` subpath, in the project config                                                                                                                                                                                              | `react-app` (#3338)          |
| Tailwind, `prettier-plugin-tailwindcss` in `.prettierrc` `plugins`, the Tailwind sync generator in `sync` and in `build`, `dev`, `serve`                                                                                                                                                                          | `react-app` (#3338)          |
| the root `tsconfig.scripts.json` for the root Vitest or Vite config, which the root `tsconfig.json` references first                                                                                                                                                                                              | `react-app` (#8925)          |
| `tsconfig.scripts.json` for `sdk-it.config.ts`, `openapi.ts` and `prisma.config.ts`, which `tsconfig.json` references                                                                                                                                                                                             | `node-app`, `prisma` (#5649) |

The Git hooks are the same in each repo. `Sync` stages `**/tsconfig*.json` and `**/styles.css`: it stages only a file that a sync generator wrote, so the second glob matches nothing in a repo with no Tailwind.

### Versions that the generators write

- **The Nx family has one exact version.** `init` sets the root `nx` and each root `@nx/*` to `nxVersion`, also when the version is already there and is another one, a newer one included. Then npm installs one `nx` (#4532). An app generator adds its `@nx/*` packages at the same `nxVersion`. A test checks that the root `nx` equals `nxVersion` after `preset`, and that no root `@nx/*` has another version.
- **A missing `@zukhruf/*` package gets the version of `@zukhruf/nx` itself.** nx release gives each public package of zukhruf the same version, so the generator reads its own `package.json` and writes no list of versions. A version that is already there stays.
- **The other root tools have exact versions** from one module, `src/generators/versions.ts`, that the app generators share: TypeScript 7 as `@typescript/native: "npm:typescript@7.x"` and the TypeScript 6 API as `typescript: "npm:@typescript/typescript6@6.x"` (see [Decisions and their reasons](#decisions-and-their-reasons)), ESLint 10, Prettier 3, `@trivago/prettier-plugin-sort-imports`, the peer `typescript-eslint` of `@zukhruf/eslint`, and `@eslint/js`, which the presets of `@nx/eslint-plugin` load. `init` adds a missing package at that version, and keeps a version that is already there.
- **`allowScripts`** names each install script of a package that the generator installs: `nx: false` and `unrs-resolver: false`. `init` adds a missing name, and keeps a decision that is already there. The smoke test of 2026-11-18 proved the list: `npm install` with `strict-allow-scripts=true` passed.

### The workspace scope

The root package name is `@<scope>/source`. `nx new` writes it from the folder name (`@nx/workspace/dist/src/generators/new/files-integrated-repo/package.json__tmpl__`). One function reads the scope from that name, and each generator calls it: the `importOrder` of `.prettierrc` here, and the name of a generated client (`@<scope>/<app>-client`) and the portless domain in `node-app` (#3338). That is 3 places (#4080). The function stops with an error when the name has no scope. A generator never writes a fallback scope, so no repo gets the scope of another repo (factory falls back to `@factory`).

### Install the dependencies and the hook links

A generator returns its install as a callback. Nx runs the callback after it writes the files, and not in a dry run.

- Both generators return `runTasksInSerial(installPackagesTask(tree), linkHooks)` (`@nx/devkit/dist/src/generators/run-tasks-in-serial.js:9-15`, `@nx/devkit/dist/src/tasks/install-packages-task.js:15-42`). `installPackagesTask` runs `npm install` only when the generator changed `package.json`, so a second run of `init` installs nothing.
- After `preset`, `nx format --all` of create-nx-workspace finds Prettier and the sort-imports plugin installed.

The `Tree` keeps a file mode, but it has no links:

- **Mode.** The generator calls `tree.changePermissions('.husky/<hook>.ts', '755')` after `formatFiles`. `formatFiles` writes each file again with no options, so a mode set before it is lost (`@nx/devkit/dist/src/generators/format-files.js:119`; `nx/dist/src/generators/tree.js:45-68`). Nx applies the mode when it writes the file (`tree.js:185-211`, `:279-292`).
- **Links.** Git runs `.husky/pre-commit`, so `.husky/pre-commit` is a link to `pre-commit.ts`. The `Tree` cannot write a link, so the callback writes each missing link with `fs.symlink`.

`prepare` sets `core.hooksPath` when npm installs. In an empty Git repo, the install of the preset runs it. In a new folder, `git init` comes after the install, so the first `npm install` after create-nx-workspace sets it.

### What the generators do not do

- **They do not write CI, deploy or infra files.** The `dokploy` generator writes them for a deployed backend (#4603), and `npm-release` writes the CI and the npm release of a library repo (#7081).
- **They do not write a NodeNext base.** The base is the one for bundled apps. A Node library gets what Node needs in its own tsconfig from the `library` generator ([ADR 0028](./docs/adr/0028-the-library-generator-writes-a-node-package-whose-own-tsconfig-adds-what-node-needs.md)), as `@nx/js` does; the base stays as it is.
- **They do not change an ESLint config that is already there.** factory splices the configs of `@zukhruf/eslint` into an existing `eslint.config.mjs`. No consumer needs that now: the generator writes the file in a new repo, and factory and whatisgoingon already have their config.
- **They do not commit.** create-nx-workspace commits only in a new folder. In an existing repo, you make the first commit.
- **They do not delete a file or a folder** that the standard does not own. Only `preset` deletes, and only what `nx new` and `nx g` wrote a moment before: keys of `package.json`, `apps/.gitkeep` and `libs/.gitkeep`.

### What stays in factory

- The brand: the `@factory` scope fallback, the fonts, colors and favicons (#3338).
- The mirror tests `tests/workspace-mirror.test.ts` and `tests/templates-mirror.test.ts`. They prove that factory's own root files equal the output of the generator. factory keeps them, and calls `@zukhruf/nx:init` (#4611).
- `--test-force-exit` for each project: factory sets it in the options of `@zukhruf/nx/test`. The standard adds it to no project ([Docker tests](#docker-tests)), so `init` writes the plugin with no options.

### Tests of the generators

The tests use a virtual `Tree` from `createTreeWithEmptyWorkspace` of `@nx/devkit/testing`, as the tests of `@factory/foundation` do (`src/generators/init/generator.test.ts`, `src/generators/preset/generator.test.ts`). They port these tests of `tools/foundation/tests/workspace.test.ts`: the scope in `importOrder`, the full baseline, a second run that changes nothing, `targetDefaults` that are already there, and a `.prettierrc` that is already there. They drop the test of an ESLint config with a multi-line import, because `init` does not change an existing config. New tests:

- `preset` on the files of `nx new`: the result has no `packageManager`, no `apps/.gitkeep` and no `libs/.gitkeep`, `@zukhruf/nx` is in `devDependencies`, and the root `nx` and each `@nx/*` equal `nxVersion` (#4532).
- `preset` with `packageManager: 'pnpm'` stops with an error.
- `init` on a root package name with no scope stops with an error.
- `init` sets a newer `nx` and `@nx/*` down to `nxVersion`, and keeps the version of another root tool.
- Each hook that `init` creates has the mode `755`.
- The backend-neutral output: no React, Vite, Vitest or Tailwind package in `package.json`, and no app wiring in `nx.json`.

`src/migrations/baselines.test.ts` runs every later migration over the workspace of an old release and compares it with what the generators write now ([ADR 0040](./docs/adr/0040-a-test-compares-the-migrated-workspace-of-an-old-release-with-a-fresh-one-and-the-generators-keep-one-order-of-plugins.md)). When you change what a generator writes, ship a migration or add an accepted row with its reason.

### Test the preset

A commit to main is a release (root [ADR 0007](../../docs/adr/0007-release-does-not-wait-for-ci.md)), so a test of the generators runs on a published version. `e2e:smoke` and `e2e:upgrade` do it. `e2e:image` runs the generators of the checkout, so run it by hand before a change of the generators ships. `.github/workflows/nightly.yml` runs the three each day and on `workflow_dispatch`, and no release waits for them ([ADR 0020](./docs/adr/0020-two-nightly-checks-run-the-generated-workspace-and-compare-an-upgraded-one-with-a-fresh-one.md)):

```sh
npx nx run nx:e2e:smoke                         # the newest release that npm has whole
npx nx run nx:e2e:smoke --args="--version=0.8.57"
npx nx run nx:e2e:upgrade
npx nx run nx:e2e:image
```

- `e2e:smoke` makes a workspace with the preset, `node-app`, `react-app`, `pair`, `prisma`, `auth` and `ui-package`, commits it through its hooks, removes what Git ignores except `node_modules`, and runs `nx run-many -t lint typecheck build test --skip-nx-cache`. The tests of the db package need Docker. Give the version in `--args`: Nx reads a `--version` of its own command line.
- `e2e:upgrade` makes the same workspace with the newest release older than a day, moves it to the newest release that npm has whole with `nx migrate` and its migrations, and compares it with a workspace made with that release: `targetDefaults`, `namedInputs` and `plugins` of `nx.json`, the `nx` key and `project.json` of each project, and the edges of the task graph. It prints each difference with its two values.
- `e2e:image` needs Docker. It writes two workspaces for each `--bundler`, gives them the `@zukhruf/*` versions of the newest release that npm has whole, builds the Dockerfile of the backend and tests the containers; the image of `--bundler=none` runs on Node and on Bun. The first is a `node-app` that imports a `library`, whose npm package the lockfile also holds at another version (#10017): the service of `compose.yml` with the source of a laptop and with the image in a folder that has no source, the start without `BUILD_SHA`, the health check, the port, the answer that only the version of the library gives, the process, the stop, the span of a request at an OTLP receiver with its ids in the log, the stop when that receiver answers 401, and the source line of an error in the log. The second adds `react-app`, `pair`, `prisma` and `auth`: the page of the web app, the start on a Postgres, and a route of better-auth.
- Each check takes the newest release that npm has whole, and npm then installs what it had at that time (its option `before`). A release puts its packages on npm one after the other, for some minutes, and a `^` range would take the ones that are there already (#10280).

### Who uses the generators

| Consumer       | How                                                   | Record          |
| -------------- | ----------------------------------------------------- | --------------- |
| meddit         | `preset`, `node-app`, `react-app`, `pair`             | #4606           |
| meddit         | `prisma`                                              | #4607           |
| meddit         | `dokploy`                                             | #4608           |
| tokenshare     | `dokploy`, `npm-release`                              | #8333           |
| factory        | `init`, `node-app`, `react-app`, `pair`, `ui-package` | #4611           |
| semantic-layer | `preset`, `node-app`                                  | #8758 (datahub) |

The decisions are in [ADR 0009](./docs/adr/0009-a-preset-and-an-init-generator-start-a-repo-from-nothing.md). The backlog item of the generators is #3337.

## app generators

Four generators add the projects of the standard: a backend, a web app, the pair of the two, and a UI package. factory wrote them in its private package `@factory/foundation`; whatisgoingon, text2sql and deepagents hold copies. meddit is the third repo of the same kinds, so they move here (#3338). Each runs [`init`](#add-the-standard-to-an-nx-workspace) first.

### Add a backend, a web app and their pair

```sh
npx nx g @zukhruf/nx:node-app apps/backend
npx nx g @zukhruf/nx:react-app apps/web
npx nx g @zukhruf/nx:pair --api apps/backend --web apps/web
npm install
npx nx sync
```

Then `npx nx run-many -t typecheck lint test build` passes, and `npx nx run @acme/backend:serve` runs the backend in the stack, on the port of the root `.env`. The image of the backend has the web build in it and reports its commit:

```sh
BUILD_SHA=$(git rev-parse HEAD) BACKEND_WATCH= docker compose up --build --wait backend
curl -s http://localhost:3000/api/healthz   # {"status":"ok","sha":"<git rev-parse HEAD>"}
```

### Add a UI package

```sh
npx nx g @zukhruf/nx:ui-package packages/ui --importPath @acme/ui
```

### Add a Node library

```sh
npx nx g @zukhruf/nx:library @acme/signals --visibility=public --description="Signals of a session."
```

It writes `packages/signals` in the shape of zukhruf's packages, and keeps a `README.md` or `src/index.ts` that is already there, so a package whose API was put on paper first keeps its paper ([ADR 0028](./docs/adr/0028-the-library-generator-writes-a-node-package-whose-own-tsconfig-adds-what-node-needs.md)).

Its `eslint.config.mjs` spreads the root config and `modernNodeRecommended`: the root applies Modern Node to config files only, because a browser bundle must stay out of it, so each project that runs on Node opts in, as `node-app` and `prisma` do.

### Signature of the app generators

```ts
// @zukhruf/nx:node-app
interface NodeAppOptions {
  directory: string; // the project root, for example apps/backend
  port?: number; // for a new app the first free one from 3000: PORT in .env.example, portless --app-port, EXPOSE, the service in compose.yml, BACKEND_PORT in the root .env
  bundler?: 'esbuild' | 'none'; // what the image runs: esbuild for a new app, a bundle; none, the TypeScript source
}

// @zukhruf/nx:react-app
interface ReactAppOptions {
  directory: string; // the project root, for example apps/web
}

// @zukhruf/nx:pair
interface PairOptions {
  api: string; // the project root of a node-app
  web: string; // the project root of a react-app
}

// @zukhruf/nx:ui-package
interface UiPackageOptions {
  directory: string; // under packages/, for example packages/ui
  importPath: string; // a scoped package name, for example @acme/ui
}

// @zukhruf/nx:library
interface LibraryOptions {
  importPath: string; // a package name in the workspace scope, for example @acme/signals
  visibility: 'public' | 'private'; // public: publishConfig.access public; private: "private": true
  description: string; // the package.json description
  directory?: string; // packages/<name without the scope>
  tags?: string; // Nx project tags, separated by commas
}
```

Each schema sets `additionalProperties: false`. The project name is the package name: `@<scope>/<last segment of directory>`, for example `@acme/backend`.

### What each app generator writes

| Generator    | Files of the project                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Root and nx.json                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node-app`   | `src/server.ts` (terminus; the `#!/usr/bin/env -S node --import ./src/env.ts --import ./src/instrumentation.ts` and `// @nx-target-name: serve` header, which starts the server on the host and marks a node-app; no tsx, #9834; SIGTERM drains and exits 0, and an uncaught exception or unhandled rejection runs the same drain and exits 1), `app.ts` (Hono on `/api`), `env.ts` (zod: `HOST` and `DEPLOYMENT_ENVIRONMENT` required, `BUILD_SHA`, `LOG_PRETTY`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`, no `NODE_ENV`), `instrumentation.ts` ([logs and traces](#send-the-logs-and-the-traces-of-a-backend)), `logging.ts` (the evlog config on `serverPreset()` of `@zukhruf/evlog`: an OTLP `RemoteSink` when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, pretty output when `LOG_PRETTY` is `true`, `DEPLOYMENT_ENVIRONMENT` and `BUILD_SHA`, as `commitHash` and `version`, on each event; each warning of the process is the event `process.warning`, `NODE_NO_WARNINGS=1` in the image and the service stops Node's own line, and `OTEL_LOG_LEVEL=warn` there stops the plain line that the OpenTelemetry SDK prints when a collector refuses a batch; `app.ts` registers its `requestLogging(config)`), `startup.ts`, `routes/healthz.route.ts`, `testing/server.ts` (`startServer({ signal })`: starts `src/server.ts` in a process of its own on a free port of `127.0.0.1`, with only the environment values that it names, waits for the `server.started` event, and gives `url` and its disposal), `app.test.ts` (calls the app only over HTTP through `startServer`, so `tests/no-app-code-import` and `tests/no-backing-service-import` of `@zukhruf/eslint` pass); `@zukhruf/process` in `devDependencies`; `.env.example` (`NODE_ENV=production`, `HOST=127.0.0.1`, `ALLOWED_ORIGINS=`, `LOG_PRETTY=true`, `DEPLOYMENT_ENVIRONMENT=local`, `OTEL_EXPORTER_OTLP_ENDPOINT` with the collector of `compose.yml`, and `OTEL_EXPORTER_OTLP_HEADERS` commented out) and `.env` (when missing); `Dockerfile` (`HOST=0.0.0.0`); `openapi.ts` and `sdk-it.config.ts` as `sdk-it init` 0.53.43 writes them (`defineOpenApi` on `tsconfig.app.json`; `openapi`, `name` and `packageName`), and the client stub in `.sdk-it/` with the fields and dependencies that `sdk-it generate` 0.53.43 assigns, so it writes the stub back unchanged (`implicitDependencies` on the backend, `sdk` after `^build-deps`, ADR 0021); the `build-deps` target of the backend; the tsconfigs, with `tsconfig.scripts.json` for `sdk-it.config.ts` and `openapi.ts`; `eslint.config.mjs` with `hono`, Modern Node and the env settings | `@nx/node`, `@sdk-it/cli`, `@sdk-it/openapi`; with `--bundler=esbuild`, `@nx/esbuild` and `esbuild`; `.dockerignore` when missing; [its service in `compose.yml`](#the-service-of-a-backend) and [the local telemetry](#read-the-local-telemetry), with its server in `.mcp.json`; the client in `workspaces`; the `.sdk-it` lines of `.gitignore` and `.prettierignore`; with `--bundler=esbuild`, the `@nx/esbuild:esbuild` default with the rule of `init` (ADR 0019); the sdk-it exclusion of `production`; `generators["@nx/node"]` |
| `react-app`  | `index.html`, `src/main.tsx` (React Router 8 in data mode), `src/app/app.tsx` and its test, `src/styles.css` (Tailwind with the sync markers), `vite.config.ts` (the React Compiler, Tailwind, brotli and gzip, the portless and `/api` dev proxy, dev-server `allowedHosts` for `.localhost` and `.trycloudflare.com` (ADR 0010 decision 11), the `test` block), `tsconfig.app.json` writing to `out-tsc`, `tsconfig.spec.json`, `eslint.config.mjs` with `@zukhruf/eslint/react`, `react-router` and `tailwind`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `@nx/react`, `@nx/vite`, `@nx/vitest` with `testMode: "run"`, Vite, Vitest, Testing Library, happy-dom, Tailwind, the React Compiler with `@rolldown/plugin-babel` and `@vitejs/plugin-react`, the React types; `prettier-plugin-tailwindcss` in `.prettierrc`; the Tailwind sync generator in `sync` and in `build`, `dev`, `serve`; `generators["@nx/react"]`; the `test` default as it was; `vitest.config.mts`, `tsconfig.scripts.json` and a reference                                                                              |
| `pair`       | in the web: `src/api.ts` and the client, `zod` and `fast-content-type-parse` in its manifest; in the api: `src/routes/ui.route.ts`, its mount in `app.ts` when `UI_ROOT` is set (the process exits at startup when `<UI_ROOT>/index.html` is missing), `UI_ROOT` (optional) in `env.ts`, and the Dockerfile again with the web build and `UI_ROOT=/app/<web>/dist`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ui-package` | `package.json` with the `development` export of `src/index.ts`, `src/package-name.tsx` (a `PackageName` component), `vite.config.ts` (a library with `vite-plugin-dts`), the tsconfigs, `eslint.config.mjs` with `@zukhruf/eslint/react` and `tailwind`, `tests/public-api.test.mjs`, `tests/package-name.test.mjs` (renders `PackageName` in happy-dom under `node:test`; `@happy-dom/global-registrator` and `react-dom` in its `devDependencies`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the React root packages; `fsevents: false` in `allowScripts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `library`    | `package.json` (`type: module`; the export map with `@<scope>/source` → `./src/index.ts` first, then `types`, `import` and `default` in `dist`; `files`; the root `license`; `publishConfig.access: public` and `repository` with its `directory`, from the root `repository`, or `"private": true`), `project.json` (`projectType: library`, the tags), `tsconfig.json`, `tsconfig.lib.json` (`src` → `dist`, and on a base that is not already so: `module` and `moduleResolution` `NodeNext`, `emitDeclarationOnly: false`, `rewriteRelativeImportExtensions`, `importHelpers: false`, `types: ["node"]`), `tsconfig.spec.json`, `src/index.ts` when missing, `eslint.config.mjs` with Modern Node when missing; the reference in the root `tsconfig.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `@types/node` when the library tsconfig adds `types: [\"node\"]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

The targets of a project are in the `nx` key of its `package.json`: the generators pass `useProjectJson: false` to Nx, and Nx 24 always registers its inference plugins, so the targets come from those plugins. `format`, `lint`, `test` (node) and `typecheck` come from the inference plugins; `node-app` writes `build` (an ESM esbuild bundle of `server.ts`, `env.ts` and `instrumentation.ts`, which share their modules, each npm package external, with a `require` banner; with `--bundler=none`, an `nx:noop` after `^build`), `serve` (`docker compose up --build --watch <app>`, [the app in the stack](#serve-a-backend-in-the-stack)) and `portless` (`<app>.<scope>`). `react-app` writes `portless`, `dev` and `serve` with `NODE_ENV=development` (Vite turns React Fast Refresh off under production), and the `test` target of the project (`NODE_ENV=test`, because production React has no `act()`; its `dependsOn` is the rule of `init`, ADR 0019).

Both app generators add `PORTLESS_UNPRIVILEGED=1` and `PORTLESS_HTTPS=1` to `targetDefaults.portless.options.env` in `nx.json`, and keep any key that is already there. One portless proxy serves every app on the machine, and the first target to start it sets its mode. Unprivileged mode needs no sudo, so an agent with no TTY can start the proxy; without it, the start exits 1 with `Proxy is not running and no TTY is available for sudo`. HTTPS is set explicitly because portless 0.18 keeps the unprivileged mode when the proxy stops but resets its TLS, and an unprivileged proxy restarts on plain HTTP. That breaks the generated wiring, which expects `https://<name>.localhost`: the HMR client in `vite.config.ts` dials `wss` on port 443, and a plain-HTTP proxy does not serve 443. The generators set no `PORTLESS_TLD`: `localhost` is the default, and a set TLD replaces the TLDs that another repo's proxy saved. A repo that needs a real dev domain sets the TLD itself. A target with its own `options.env` drops this default unless that env starts with `"...": true`.

`@nx/vitest` writes `vitest.config.mts` at the workspace root for a `react-app`, unless the root has a Vitest or Vite config, or a Vitest workspace file, already. The generator puts the root config that is there in a root `tsconfig.scripts.json`, which the root `tsconfig.json` references first, because the root lint reads it with types ([ADR 0022](./docs/adr/0022-a-tsconfig-type-checks-every-generated-ts-file-and-typed-lint-has-no-default-project.md)). It writes neither for a config that is no TypeScript file or that a tsconfig includes already. A `tsconfig.scripts.json` whose `exclude`, its own or one that it extends, names the config stays as it is, and a warning names the edits by hand: the reference is one of them when the root `tsconfig.json` does not reach that file. When the root `tsconfig.scripts.json` has a syntax error, it stays as it is and gets no reference, and a warning names the file and the error.

### Run node-app again

A second run of `node-app` on a backend adds what is missing and keeps what is there ([ADR 0017](./docs/adr/0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md), decision 4). It never moves an app to a newer template or version: a migration does that.

- Each file of the project that is there stays, with your changes and those of `pair`, `prisma` and `auth`. A file that you deleted is written again.
- `package.json` gets each dependency and each target that it lacks. `build` is the exception: it says what the image runs, so without it `node-app` stops and asks for `--bundler`. `.env.example` gets each variable that it lacks, but not one that the template has commented out.
- The `Dockerfile` is the generator's, so it is written again, for the `workspaces`, the port and the server build that the repo has now. It keeps the web app that `pair` put in it, which `node-app` reads from its `--projects` list. After `pair` ran on two web apps, that is the last one. When you delete the `Dockerfile`, run `pair` again after `node-app`.
- `compose.yml` gets the service of the app when no service has its name. A service that is there stays, and so do the values, keys and comments of the rest (one that builds the `Dockerfile` of another app gives a warning) ([The service of a backend](#the-service-of-a-backend)).
- `compose.yml` also gets each service of [the local telemetry](#read-the-local-telemetry) that it lacks, and `.mcp.json` its server. One that is there stays, and a second app adds no second copy.
- The root `.env.example` and `.env` get each switch of the app and of the telemetry that they lack, and `COMPOSE_PROFILES` gets the service and `telemetry`, also after you took one out. A value that is there stays. A missing `.env` starts as the example.
- The port stays the `PORT` of `.env.example`. With another `--port`, `node-app` changes nothing for it and logs the places to change.

Before #10013, a second run wrote the app as new. Run `pair`, `prisma` and `auth` again on an app that lost their lines: each adds what is missing, and keeps a dependency version or a target that is there, with the one exception of `react-router` in [What the auth generator writes](#what-the-auth-generator-writes).

### What the image runs

`--bundler` says how the image gets the server's code ([ADR 0039](./docs/adr/0039-node-app-runs-a-bundle-or-the-source-in-the-image-by-the-option-bundler.md)):

|                                                      | `esbuild`, the default                                                                                                     | `none`                                                                                             |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Process 1                                            | `node --enable-source-maps`, `--import` of `<app>/dist/env.js` and `<app>/dist/instrumentation.js`, `<app>/dist/server.js` | `node`, `--import` of `<app>/src/env.ts` and `<app>/src/instrumentation.ts`, `<app>/src/server.ts` |
| Workspace packages                                   | in the bundle                                                                                                              | their own `dist`, in the image                                                                     |
| `build`                                              | `@nx/esbuild:esbuild`                                                                                                      | `nx:noop`: it builds the workspace packages only                                                   |
| The app declares, for a workspace package it imports | the npm packages of that package                                                                                           | the package, as `*`                                                                                |
| Runtime image                                        | `node:lts-alpine`                                                                                                          | the build argument `RUNTIME`, `node:lts-alpine` when it is not given                               |

With `none`, the image runs on any runtime that has a `node` command and a user 1000:

```sh
docker build --file apps/backend/Dockerfile --build-arg BUILD_SHA=$(git rev-parse HEAD) --build-arg RUNTIME=oven/bun:alpine .
```

Without `--bundler`, `node-app` run again, `pair`, `prisma` and `auth` keep what the app has. The executor of its `build` target says it. `--bundler` with the other value switches the app: it replaces the `build` target, the `Dockerfile` and the service in `compose.yml`, and nothing else. A service that you changed stays, with a warning that names the keys that `serve` needs. Then change what `package.json` declares for the workspace packages that the app imports, and run `npm install`, as the image installs from the lockfile:

- `nx run <app>:lint` names what is missing, and `lint --fix` adds it.
- After a switch to `esbuild` and `--fix`, run `npm install`: the fix writes the range that the workspace package declares, and npm may have installed another version for the app.
- `--fix` removes nothing: remove what only the other choice needed by hand. After a switch to `none`, also remove `esbuild`, `@nx/esbuild`, `esbuild` in `allowScripts` and the `@nx/esbuild:esbuild` default from the root when no other project builds with it.

### The commit of an image

`BUILD_SHA=$(git rev-parse HEAD) docker compose build <app>` builds the image with its commit. On a laptop whose root `.env` has `BACKEND_WATCH=true`, put `BACKEND_WATCH=` before it too: with it, Compose builds the stage of a laptop. The runtime stage has `ARG BUILD_SHA` and `ENV ... BUILD_SHA=$BUILD_SHA`, `env.ts` accepts a non-empty string or nothing, and `/api/healthz` returns `{ "status": "ok", "sha": <BUILD_SHA or null> }`. So a deploy can tell the new container from the old one. An image built without the build arg gets an empty `BUILD_SHA`, and `env.ts` stops it at start. terminus answers `/healthz` (no `/api`) for the `HEALTHCHECK`.

### The service of a backend

`compose.yml` at the workspace root is the stack of the workspace, and an environment is a configuration of it ([ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)). The file is yours: add your own services to it. `node-app` adds one service, with its two parts, for each app whose folder name no service has, for example for `apps/backend`:

```yaml
services:
  # @zukhruf/nx:node-app adds this service when it is missing, and keeps the one that is here.
  backend:
    profiles:
      - backend
    extends:
      service: backend-build${BACKEND_IMAGE:+-off}
    image: ${BACKEND_IMAGE:-acme-backend${BACKEND_WATCH:+-watch}}
    env_file:
      - path: ${BACKEND_ENV_FILE:-apps/backend/.env}
        required: false
    environment:
      HOST: 0.0.0.0
      PORT: 3000
    ports:
      - 127.0.0.1:${BACKEND_PORT:-0}:3000
    depends_on:
      telemetry-collector:
        condition: service_healthy
        required: false
      telemetry-mcp:
        condition: service_started
        required: false

  # Part of backend while BACKEND_IMAGE is empty. It never starts by itself: put its profile in no .env.
  backend-build:
    profiles:
      - backend-build
    build:
      context: .
      dockerfile: apps/backend/Dockerfile
      args:
        BUILD_SHA: ${BUILD_SHA:-local}
      target: ${BACKEND_WATCH:+watch}
    environment:
      NODE_ENV: production
      NODE_NO_WARNINGS: '1'
      OTEL_LOG_LEVEL: ${OTEL_LOG_LEVEL:-warn}
    command: ${BACKEND_WATCH:+node --watch --import ./apps/backend/src/env.ts --import ./apps/backend/src/instrumentation.ts apps/backend/src/server.ts}
    develop:
      watch:
        - action: sync
          path: apps/backend/src
          target: /workspace/apps/backend/src
          initial_sync: true
        - action: rebuild
          path: apps/backend/package.json
        - action: rebuild
          path: package-lock.json

  # Part of backend while BACKEND_IMAGE names an image: with no build, up --build pulls it. Compose refuses a service with no image.
  backend-build-off:
    profiles:
      - backend-build-off
    image: ${BACKEND_IMAGE:-acme-backend${BACKEND_WATCH:+-watch}}
    pull_policy: always
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: '3'
```

`backend` is the only service that runs. It extends one of its parts, and `BACKEND_IMAGE` says which:

- **Empty, on a laptop and in a test:** `backend-build`, which has the `build`, the watch command and Compose watch. The built image gets the name `acme-backend`, and the stage of a laptop `acme-backend-watch`.
- **An image, in production:** `backend-build-off`, which has no `build`. `docker compose up --build` builds each service that has one, whatever its `pull_policy`, and Dokploy starts a stack with that command in a folder that has no source. With no `build` it pulls the image, whose `CMD` runs, also when `BACKEND_WATCH` is set. `pull_policy: always` gets the new image of a tag that the server has already, so an image that only this machine has is refused. What only production needs is in this part, so the service of a laptop has none of it: `prisma` adds the URL of the database, and [`dokploy`](#dokploy-generator) the route.

With `--bundler=none`, the image has the source. So `backend-build` has no `target` and no `environment`, both names are `acme-backend`, and Compose watch writes to `/app/apps/backend/src`.

The name of the service, its profile and its variables come from the folder of the app: `apps/mail-worker` gives `mail-worker`, and `MAIL_WORKER_` in place of `BACKEND_`. So `services/api` gets no service beside the `api` of `apps/api`, and `node-app` warns with both Dockerfiles: add a service of another name by hand, and name it in the `serve` of `services/api`. These variables of the root `.env` configure it:

| Variable           | Without it                                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMPOSE_PROFILES` | the service does not start                                                                                                                                                             |
| `BACKEND_PORT`     | a free port of `127.0.0.1`, which `docker compose port backend 3000` prints                                                                                                            |
| `BACKEND_WATCH`    | the `target` and the `command` are empty, so the image and its `CMD` run; any value, also `false`, runs the source under `node --watch`, with `--bundler=esbuild` in the stage `watch` |
| `OTEL_LOG_LEVEL`   | `warn` (`--bundler=esbuild` only; with `none` the image sets it)                                                                                                                       |
| `BACKEND_IMAGE`    | Compose builds the image; production names the one of a registry, and `serve` then stops, as there is nothing to watch                                                                 |
| `BACKEND_ENV_FILE` | the server gets the variables of `apps/backend/.env`; production names the one file beside `compose.yml`, `.env`                                                                       |
| `BUILD_SHA`        | `/api/healthz` reports `local`                                                                                                                                                         |

The settings of the server stay in the `.env` of the app, and the server gets no variable of the root `.env`. Compose gives it that one file: `.env.local` or `.env.serve` of the app, which Nx loads for its other tasks, does not reach it. `HOST` and `PORT` are in the service, because the `.env` of the app has `HOST=127.0.0.1`, which no published port reaches in a container.

When the service is added, each value that you wrote keeps its text, such as `mode: 0440`, and its tags, aliases and comments; the layout of the file can change. A name that an alias or a merge key brings under `services:` counts as there. `node-app` does not read the files of `include:`, so a service of the same name in one of them gets the keys of the added one too: write the service in `compose.yml` yourself in that case. A service of yours with the name of a part, such as `backend-build`, stops `node-app`.

A switch of `--bundler` and the migrations move the service and its parts only while the three have the values that `node-app` wrote, and they keep your comments. They leave all three as they are, with the keys to write by hand, after you changed a value in one, or when a key that goes holds a comment, or one that changes an anchor.

`node-app` stops, and writes nothing, when the root has a `compose.yaml`, `docker-compose.yml` or `docker-compose.yaml`, because Docker Compose reads one file only: rename it to `compose.yml`. It also stops at a `compose.yml` that it cannot edit, such as one with two YAML documents or with an alias as `services:`: add the service by hand.

No service that a generator writes has a required variable (`${NAME:?…}`): Compose refuses the whole file when one is missing, also when the profile of its service is off.

### Serve a backend in the stack

`nx run <app>:serve` runs `docker compose up --build --watch <app>`, so a laptop needs Docker. Compose copies each saved file of `src` into the container, and `node --watch` restarts the server: a save reaches the running server in about 1 s. A change of the app's `package.json` or of `package-lock.json` builds the image again. A change of a workspace package needs a new `serve`. Ctrl+C stops the container, and not the other services of the stack.

`node-app` writes the switches of a laptop into the root `.env.example`, and into the root `.env`, which Git ignores: copy the example after a clone. Without it, `serve` runs the image on a free port and restarts at no save.

```sh
COMPOSE_PROFILES=backend,telemetry
BACKEND_PORT=3000
BACKEND_WATCH=true
TELEMETRY_MCP_PORT=28766
```

- With `--bundler=esbuild` the container runs the stage `watch`, because the image has no source. It builds the workspace packages that the app imports, and not the app, so `serve` starts while the source has a type error. It has no health check, runs as root, and `/api/healthz` reports the commit `null`.
- `127.0.0.1` in the `.env` of the app is the container itself, not the laptop. For the database, [`prisma` gives the service its own URL](#the-services-of-the-database). A server on the host has the name `host.docker.internal` in Docker Desktop, and a service of `compose.yml` has its service name.
- The `serve` that `@nx/js/node` infers from the header of `src/server.ts` is replaced by the one of `package.json`.

### Read the local telemetry

`serve` also starts the telemetry of the workspace, and the backend sends its logs and spans there: ClickStack without its web UI, as three services of `compose.yml` under the one profile `telemetry` ([ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md), decision 9). A second app sends to the same three.

| Service                | What it does                                                    | Memory limit | Used, with one backend |
| ---------------------- | --------------------------------------------------------------- | ------------ | ---------------------- |
| `telemetry-clickhouse` | keeps the rows for 7 days, in the volume `telemetry-clickhouse` | 512 MiB      | 127 MiB                |
| `telemetry-collector`  | takes OTLP on `http://telemetry-collector:4318`, in the stack   | 256 MiB      | 47 MiB                 |
| `telemetry-mcp`        | runs read-only SQL for an agent on `http://127.0.0.1:28766/mcp` | 256 MiB      | 78 MiB                 |

- The three were healthy 3 s after a start on an empty volume (2026-12-27), and used about 330 MiB together after 10,000 logs and 20,000 spans.
- Never lower the limit of ClickHouse: at 256 MiB it refused rows, most of the data was lost, and its health check still passed.
- `OTEL_EXPORTER_OTLP_ENDPOINT` in the `.env` of the app names the collector. A test has no such file, so it sends nothing, and the env file of production names the real backend.
- To run without the telemetry, take `telemetry` out of `COMPOSE_PROFILES` and the endpoint out of the `.env` of the app. With the endpoint and no collector the backend still runs, reports the lost logs on stderr, and its stop takes about 6 s in place of 0.2 s.
- Two workspaces whose stacks run at once need two ports, so the first `TELEMETRY_MCP_PORT` is a number from 28500 to 29499 that comes from the `name` of the root `package.json`; for `@acme/source` it is 28766. A port that the root `.env.example` or `.env` has stays. When two workspaces still meet on one, change it in both files and in the URL of `.mcp.json`.
- A volume `telemetry-clickhouse` that has keys of its own, or that another service mounts, stops `node-app`, because two servers on one volume lose its data. Add the service by hand, with a volume of another name.

An agent reads it through the MCP server of ClickHouse. `node-app` adds the server `telemetry` to `.mcp.json` at the root, the file that Claude Code reads for a project, beside the servers that are there. The server answers only while the profile `telemetry` runs: start `serve`, or `docker compose up --wait telemetry-mcp telemetry-collector` alone. Claude Code asks once whether to trust the servers of the file, and it connects at its start, so reconnect with `/mcp` when the stack started later.

The tool `run_query` takes ClickHouse SQL. An answer is cut at 64 KiB, so name the columns and give a `LIMIT`. `list_tables` has no such limit and gave 71,525 characters: the tables are `otel_logs` and `otel_traces`. Each value of `LogAttributes` and `SpanAttributes` is text, so compare a status with `'500'`.

```sql
-- The last log events of a service
SELECT Timestamp, SeverityText, Body FROM otel_logs
WHERE ServiceName = 'backend' ORDER BY Timestamp DESC LIMIT 20;

-- The log events with a requestId, an event or a status
SELECT Timestamp, ServiceName, TraceId, LogAttributes FROM otel_logs
WHERE LogAttributes['requestId'] = '<id>';
SELECT Timestamp, Body FROM otel_logs
WHERE LogAttributes['event'] = 'server.started' ORDER BY Timestamp DESC LIMIT 20;
SELECT Timestamp, ServiceName, LogAttributes['requestId'] AS requestId FROM otel_logs
WHERE LogAttributes['status'] = '500' ORDER BY Timestamp DESC LIMIT 20;

-- The spans and the logs of one trace
SELECT Timestamp, 'span' AS kind, SpanId, ParentSpanId, SpanName AS name, SpanAttributes AS attributes
FROM otel_traces WHERE TraceId = '<id>'
UNION ALL
SELECT Timestamp, 'log', SpanId, '', Body, LogAttributes
FROM otel_logs WHERE TraceId = '<id>'
ORDER BY Timestamp;
```

### Send the logs and the traces of a backend

On a laptop they go to [the local telemetry](#read-the-local-telemetry). Elsewhere, set `OTEL_EXPORTER_OTLP_ENDPOINT` to the URL of an OTLP collector, and the headers that it asks for in `OTEL_EXPORTER_OTLP_HEADERS`. The logs and the spans go to the same endpoint. Without it the backend writes its log to stdout, and its warnings and errors to stderr, starts no OpenTelemetry SDK and sends nothing ([ADR 0042](./docs/adr/0042-node-app-writes-an-opentelemetry-start-and-node-loads-env-and-instrumentation-before-the-server.md)).

- Each request gives one server span with the name of its route, such as `GET /api/orders/:id`. Its `url.full` is the origin only, because a URL can hold an id or a token. `/api/healthz` and `/healthz` give none.
- Each log event of a request holds the `traceId` and `spanId` of its span.
- The logs and the spans name one resource, `resourceAttributes` of `src/logging.ts`: `service.name`, `deployment.environment.name` and, in an image, `service.version`. evlog adds `deployment.environment` and `vcs.commit.id` to that of the logs.
- Each log keeps the record shape of evlog 2: the body is the JSON of the event, and each top-level field is an attribute.
- When the collector refuses or loses logs, a `process.warning` line on stderr says how many and why. It does not go to the collector.
- A stop sends the last spans and then the last logs, each for at most 3 s (`lastExportMs` of `src/logging.ts`), so it ends before Docker kills it at 10 s. At the limit, a line on stderr says what the stop gave up: `telemetry.shutdown.failed` for the spans, and `logs.flush.failed` for the logs, whose number is then unknown. A start that `src/env.ts` refuses has the same limit for its log.
- The backend writes no log file.
- `src/instrumentation.ts` sends traces only, because evlog sends the logs. It traces no library: add the instrumentation of one to `instrumentations`, for example `new PgInstrumentation()`.
- `src/env.ts` takes `http/json` or `http/protobuf` as `OTEL_EXPORTER_OTLP_PROTOCOL` and as `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`, and stops the server at `grpc`, over which evlog sends no log.
- The SDK reads each other `OTEL_*` variable itself. evlog reads only `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_COMPRESSION`, `OTEL_EXPORTER_OTLP_PROTOCOL`, the `OTEL_EXPORTER_OTLP_LOGS_*` form of each, `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES`. So `OTEL_EXPORTER_OTLP_TIMEOUT` and `OTEL_SDK_DISABLED` change nothing for the logs.
- `OTEL_LOG_LEVEL` is `warn` in the image and in the service: at `info`, the default, the SDK prints a line that is not JSON when a collector refuses a batch. Set it to `debug` to see what the SDK does.
- Declare `@opentelemetry/api` as a range, never as one version: the SDK and each traced library share one copy of it.
- Start the server only with both `--import` flags. Without them, nothing checks the environment and no library is traced, and no error says so.

### The npm ci layer of an image

The stage `manifests` copies `package-lock.json`, `package.json`, `.npmrc` and the manifest of each workspace (`COPY --parents`). Two stages start from it: `dependencies` installs what the image runs, with `npm ci --omit=dev --workspace <package>` from the root lockfile, and `source` runs `npm ci` and copies the tree after it. With `--bundler=esbuild`, `build` and `watch`, the stage of a laptop, start from `source`; with `none`, `build` does both. So a change to a source file reuses both installed layers. `dependencies` first deletes the `devDependencies` of each manifest: npm also installs an optional peer that the lockfile holds for a devDependency, and nx, vite and typescript would come into the image (985 MB against 412 MB for a backend with a web app, Prisma and sign-in). The manifest globs come from the `workspaces` of the root `package.json` when `node-app` or `pair` runs (`apps/*` gives `apps/*/package.json`), never from `**/package.json`, which also matches the provider manifests in `.terraform`. After a change of `workspaces`, run `node-app` again, which writes the file for the globs of now and keeps the paired web app, or add a line. `--parents` needs Dockerfile 1.20, which the stable `# syntax=docker/dockerfile:1` gives.

### Versions that the app generators write

- The packages of the apps have exact versions in `appPackageVersions` of `src/generators/versions.ts`, the latest on 2026-11-18: Hono 5.0.6, `@hono/node-server` 2.2 and evlog 2.41 (2026-12-26, #9833), zod 4.6, sdk-it 0.53.43 (2026-12-21, #9477), esbuild 0.28, `@hono/otel` 1.4, `@opentelemetry/api` `^1.10.0`, the one range, `@opentelemetry/sdk-node` 0.303 and `@opentelemetry/semantic-conventions` 1.45 (2026-12-26, #9833), React 19.3, React Router 8.5, Vite 8.3, Vitest 5.1, Tailwind 4.3, `@vitejs/plugin-react` 6.3, `@rolldown/plugin-babel` 0.3, `vite-plugin-dts` 5.1.
- An app generator reads the root package names before the generator of Nx runs. After it, a package of the app that was not there gets its pin, also over the version that Nx wrote; a version that was there stays. Each root `nx` and `@nx/*` gets `nxVersion`.
- `node-app` pins the root `hono` to the backend's version too. The root's `@sdk-it/openapi` brings `@sdk-it/hono`, whose peer is `hono ^5.0.3`, and evlog, `@hono/node-server` and `@zukhruf/authentication` type against the root copy, so a second copy beside the backend's pin fails the typecheck: `HonoRequest` of one copy is not that of the other (#7272).
- Residue goes when the run added it: `@swc/helpers`, the root `react` and `react-dom` (each project declares its own), `@vitest/ui`, and for `ui-package` `@babel/core`, `@babel/preset-react`, `ajv` and the root `vite-plugin-dts`.
- `allowScripts`: `@parcel/watcher: false`, `protobufjs: false` (`@opentelemetry/sdk-node` brings it) and `fsevents: false` from `node-app`, and `esbuild: true` with `--bundler=esbuild`; `fsevents: false` from `ui-package`, because its `vite` brings it. A decision that is there stays.
- `overrides`: `@juristr/nx-tailwind-sync` takes the one `@nx/devkit` (#4532).

### Where the Nx plugins come from

`@nx/node`, `@nx/react`, `@nx/vite` and `@nx/vitest` are optional peers. An app generator requires the plugin from `@zukhruf/nx`, and else installs it at `nxVersion` into a temporary folder with `ensurePackage` of `@nx/devkit`, as the generators of Nx do. The plugin's own generator adds it to the root `package.json`. A repo with only a backend installs no React, Vite, Vitest or Tailwind package.

### Errors of the app generators

| Error                                                                                   | When                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/backend has the port 3000, and two servers cannot listen on one port …`           | `node-app --port` names the port of another app, or of a `*_PORT` of the root `.env.example` or `.env`. Give another `--port`, or none to get the first free one from 3000                                                                                                                                             |
| `The root package name "acme" has no scope.`                                            | The root package is not named `@<scope>/source` (from `init`)                                                                                                                                                                                                                                                          |
| `The directory "../x" is not a folder in the workspace.`                                | `directory` leaves the workspace or is empty                                                                                                                                                                                                                                                                           |
| `apps/backend has no src/server.ts with the line …, so it is not a node-app. Run …`     | `pair --api` names a project that `node-app` did not write                                                                                                                                                                                                                                                             |
| `Docker Compose reads one file of the root, and docker-compose.yml is there. …`         | The root has `compose.yaml`, `docker-compose.yml` or `docker-compose.yaml`, alone or beside `compose.yml` (from `node-app`)                                                                                                                                                                                            |
| `compose.yml cannot get the service backend, because …. Add the service by hand.`       | `compose.yml` is a file that Compose accepts and the generator cannot edit, such as one with two documents (from `node-app`). For the service `telemetry-clickhouse` it also has a volume of that name with keys of its own, or that another service mounts; the message then ends `…, with a volume of another name.` |
| `compose.yml is not valid YAML: …`                                                      | The root `compose.yml` does not parse (from `node-app`)                                                                                                                                                                                                                                                                |
| `apps/backend has no .sdk-it/package.json, the generated client that pair gives …`      | `pair --api` names a node-app that dropped its generated client                                                                                                                                                                                                                                                        |
| `apps/backend/.env.example has no line PORT=<number>, so the port of the …`             | `pair --api` names an app whose `.env.example` has no `PORT`                                                                                                                                                                                                                                                           |
| `The build target of apps/backend has the executor …, so the generator does not know …` | `pair --api`, or `node-app` run again, names a backend whose `build` has no executor, or one that `node-app` never writes. The message names the way out, `node-app apps/backend --bundler=…`                                                                                                                          |
| `apps/backend/Dockerfile builds @acme/web, which is no project of the workspace, …`     | `node-app` run again on a backend whose paired web app was renamed or removed                                                                                                                                                                                                                                          |
| `apps/web has no vite.config.ts, so it is not a react-app. Run …`                       | `pair --web` names a project that `react-app` did not write                                                                                                                                                                                                                                                            |
| `A UI package goes under packages/, not "…".`                                           | `ui-package` outside `packages/`                                                                                                                                                                                                                                                                                       |
| `<root> already belongs to <name>.`                                                     | `ui-package` on a folder of another package                                                                                                                                                                                                                                                                            |

### What stays in factory after the move

The brand: the fonts, colors and favicons of `index.html`. The generated `index.html` has none of them; it keeps the theme script (light, dark or system, set before the first paint) and `styles.css` keeps the `dark` variant, because the standard puts them in each web app (ADR 0010). factory switches to these generators in #4611.

### Tests of the app generators

Nx reads its workspace root from `NX_WORKSPACE_ROOT_PATH` once, when its first module loads, so the `test` target of this project sets it in its `env` (`project.json`) to one folder, `node_modules/.cache/@zukhruf/nx/test/workspace-root`, outside every project glob: the test processes share it, and Nx serialises its graph builds there with its own `project-graph.lock` (#8443). A `node --test` run by hand outside the target reads the real workspace root.

The tests run each generator on a virtual `Tree` with Nx 24.0.6, which zukhruf's root installs (`src/generators/*/generator.test.ts`, helpers in `src/testing/generator-tree.ts`; a test of one part of `node-app` is beside the module of that part). They port factory's `node-app`, `react-app`, `pair` and `ui-package` tests, and add the build sha, `testMode: "run"`, `test.dependsOn` after `node-app` and `react-app`, a backend-only workspace with no React, Vite, Vitest or Tailwind package, the workspace scope in the portless domain, and no brand in the web files. They drop factory's `modern-node.test.ts` and `root-vite.test.ts`, which write to disk and read zukhruf's installed versions; the smoke test below runs lint and a strict `npm install` instead. What Nx 24.0.6 writes itself is proven by the smoke test. Each app generator's test also lints the package.json and project.json files it writes with the manifest rules of @zukhruf/eslint (`src/testing/lint-manifests.ts`), except the rules that read files beyond the manifest, its workspace root or the project graph: `manifest/dependency-checks`, `manifest/no-root-script`, `manifest/nx-family-pinned`, `zukhruf/no-generate-package-json`, `zukhruf/no-duplicate-nx-key`, `zukhruf/no-missing-asset-input` and `zukhruf/no-missing-dependency-build`. `src/testing/lint-generated-source.test.ts` lints the TypeScript of `node-app`, `prisma`, `auth` and `library` with the `eslint.config.mjs` that they write beside it, typed rules included, so a new strict rule fails there before a release (#10109). It has stubs for the types of the packages that zukhruf does not install, such as Prisma, and it leaves out `@nx/enforce-module-boundaries` and the web files of `react-app`, which `e2e:smoke` lints.

### Test the app generators

In a workspace from the published preset (`npx create-nx-workspace@latest acme --preset=@zukhruf/nx --pm=npm --nxCloud=skip --aiAgents=none --license=MIT --copyrightHolder=Acme --repository=https://github.com/acme/source`): run the 3 commands of [Add a backend, a web app and their pair](#add-a-backend-a-web-app-and-their-pair), then `npx nx run-many -t typecheck lint test build`, the first commit (each hook passes), `BUILD_SHA=$(git rev-parse HEAD) BACKEND_WATCH= docker compose up --build --wait backend`, and an `/api/healthz` that reports `git rev-parse HEAD`.

The decisions are in [ADR 0010](./docs/adr/0010-the-app-generators-move-here-and-call-the-generators-of-nx.md). The backlog item of the app generators is #3338.

## prisma generator

`prisma` writes a Postgres db package on Prisma 7 and `@prisma/adapter-pg`, and can connect a node-app to it. text2sql holds 5 copies of the package and factory 1, and meddit is the next one, so the shape moves here (#4604). The Prisma targets come from the [prisma area](#prisma). The generator writes only `up` and `down`, for [the Postgres of `compose.yml`](#the-services-of-the-database) ([ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md), decision 10).

### Add a db package

```sh
npx nx g @zukhruf/nx:prisma packages/db --backend apps/backend
npm install
npx nx sync
npx nx run @acme/db:generate
```

Then `npx nx run-many -t typecheck lint test build` passes, and the tests of `@acme/db` and `@acme/backend` run against a Postgres of `@zukhruf/testing`. Leave out `--backend` for a package that no backend uses yet. `npx nx run @acme/backend:serve` starts the Postgres of `compose.yml` first, applies the migrations to it, and then starts the backend in the stack. Give each repo whose stack runs beside another a port of its own with `--port`, for example `--port 5435`.

The database has the name of the workspace scope. All db packages of a workspace use the one Postgres of `compose.yml`, so a second one gets its port and needs only a database of its own, with `--database`:

```sh
npx nx g @zukhruf/nx:prisma packages/evidence-db --database evidence
```

Its `up` creates the database when it is missing, because `prisma migrate deploy` does. A new db package with the database name of another one stops the generator, and so does a `--port` that differs from the port of the service `database`. A db package that is there keeps its connection string: a later run that adds `--backend` gives it to the backend, with a `$` of the `up` target written as `%24`, because Nx expands a `$` in an env file, and another `--database` or `--port` changes nothing and logs where to change the value by hand. The generator reads the connection string from the `up` target of the package, in `package.json` or in `project.json`, or from its `.env.example` when `up` has none.

### Signature of the prisma generator

```ts
// @zukhruf/nx:prisma
interface PrismaOptions {
  directory: string; // the project root, for example packages/db
  backend?: string; // the project root of a node-app, for example apps/backend
  port?: number; // DATABASE_PORT, the port of this machine for the Postgres of compose.yml: the one that is there, or 5432
  database?: string; // the workspace scope for a new package: its database on that Postgres
}
```

The schema sets `additionalProperties: false`. The package name is `@<scope>/<last segment of directory>`, for example `@acme/db`.

### What the prisma generator writes

| File                                                           | Content                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema.prisma`                                                | the `prisma-client` generator with `output = "src/prisma"` and `importFileExtension = "ts"`, and the `postgresql` datasource; the models go in `models/*.prisma`                                                                                                                                                                          |
| `prisma.config.ts`                                             | `schema: '.'`, `migrations.path: 'migrations'`, `url` from `CONNECTION_STRING` and `shadowDatabaseUrl` from `SHADOW_CONNECTION_STRING`, each read only when set, so `generate` runs with none; no dotenv                                                                                                                                  |
| `migrations/migration_lock.toml`                               | `provider = "postgresql"`                                                                                                                                                                                                                                                                                                                 |
| `models/.gitkeep`                                              | the image copies `models/`, so the folder is in Git before the first model                                                                                                                                                                                                                                                                |
| `src/index.ts`                                                 | `createPrisma({ connectionString })` on the Postgres adapter, and each export of the generated client; it reads no environment                                                                                                                                                                                                            |
| `src/testing.ts`                                               | `migrated`: a `@zukhruf/testing` `Postgres.template` keyed by the sha256 of the migration files, whose build runs each `migrations/*/migration.sql` once per server with `pg` and no `_prisma_migrations` record; each test database is a clone of it                                                                                     |
| `src/index.test.ts`                                            | a query on `await migrated.database()`, a clone of the migrated template                                                                                                                                                                                                                                                                  |
| `package.json`                                                 | the `.` and `./testing` exports (`development` the source, `import` `dist`); `@prisma/client`, `@prisma/adapter-pg`, `pg` and `tslib` in `dependencies`; `prisma`, `@types/pg` and `@zukhruf/testing` in `devDependencies`                                                                                                                |
| `tsconfig.lib.json`                                            | the build: JavaScript and declarations into `dist`, with `rewriteRelativeImportExtensions`, because the generated client imports `.ts` files                                                                                                                                                                                              |
| `tsconfig.json`, `tsconfig.test.json`, `tsconfig.scripts.json` | the solution file, the tests and `prisma.config.ts`, as in node-app                                                                                                                                                                                                                                                                       |
| `eslint.config.mjs`                                            | ignores `src/prisma`; Modern Node                                                                                                                                                                                                                                                                                                         |
| `.env.example`, `.env`                                         | `NODE_ENV=production`, `CONNECTION_STRING=postgresql://postgres:postgres@127.0.0.1:<port>/<database>`, the local Postgres, and `SHADOW_CONNECTION_STRING=`; `.env` only when missing                                                                                                                                                      |
| `package.json` `nx.targets`                                    | `up`: `docker compose --file <root>/compose.yml up --detach --wait database`, then `prisma migrate deploy`, with `CONNECTION_STRING` pinned to the local URL and `DATABASE_PORT` to its port, which wins over the root `.env`; `down`: `docker compose … down database`, which also stops the services that need it, and keeps the volume |
| `Dockerfile.migration`                                         | `npm ci --workspace=<package>` installs the CLI from the lockfile, and `CMD npx prisma migrate deploy` applies the migrations to the `CONNECTION_STRING` of the container                                                                                                                                                                 |

At the root: [the services `database` and `migrate`](#the-services-of-the-database) in `compose.yml`, and their switches in `.env.example` and `.env`; `@zukhruf/nx/prisma` in `plugins`; `migrate:check` in the `dependsOn` of the `typecheck` default, with `...` (the `generate` entries are the rule of `init`, ADR 0019); `<root>/src/prisma` in `.gitignore`, under one heading for all db packages, and in `.prettierignore`; `.dockerignore` when missing; the package root in `workspaces` when no `<parent>/*` glob holds it; `@zukhruf/testing`; and `@prisma/engines: true`, `prisma: false`, `ssh2: false`, `cpu-features: false` in `allowScripts`. A second run keeps the files of the package, its `package.json` too, and adds no line or key twice. It adds a missing service `database` only when the `CONNECTION_STRING` of the package names a database on this machine; otherwise it logs the line to add. The backend gets each dependency that it lacks, and one that is there keeps its version.

With `--backend`, the node-app gets:

- `CONNECTION_STRING: z.string().min(1)` in `src/env.ts`, and the connection string of the db package in `.env.example` and in a `.env` that has no such key.
- `^up` in the `dependsOn` of `serve`: the backend imports the db package, so `serve` and `portless` start on a machine with no database.
- In its service of `compose.yml`, `depends_on` and a `CONNECTION_STRING` that names the service `database`. A service that is not as `node-app` writes it stays, with a warning that has the keys.
- In `src/startup.ts`, the client and one `SELECT 1` before the app serves, so a database that refuses the connection stops the boot. `$connect()` alone opens no connection on a driver adapter.
- `await prisma.$disconnect()` in the terminus `onSignal` of `src/server.ts`.
- `src/database.test.ts`, which imports the package through its exports.
- In `src/testing/server.ts`, a clone of `migrated` for each `startServer`, and its URL as `CONNECTION_STRING`: the server queries the database before it listens, so `app.test.ts` needs Docker. A backend with no such file, as an older `node-app` wrote it, gets none.
- In its `dependencies`, the npm packages of the db package and not the package: the bundle inlines the package and leaves them external, so the image installs them from the manifest of the backend. A backend of `--bundler=none` gets the package itself, as `*`.

### The services of the database

`prisma` adds two services to `compose.yml` when they are missing, for example for `packages/db`:

- **`database`**: the Postgres of the workspace, `postgres:18-alpine` with a named volume. It starts with the database of the first db package, and `up` creates the one of each other package.
- **`migrate`**: the one-shot image of `Dockerfile.migration`, which applies the migrations and ends. It has the parts of [the service of a backend](#the-service-of-a-backend): it builds the image while `MIGRATE_IMAGE` is empty, and pulls the one that `MIGRATE_IMAGE` names. A laptop leaves it off, because `up` applies the migrations from the source. It is of the first db package: a second one gets none, and the generator says so.

These variables of the root `.env` configure them:

| Variable                    | Without it                                                                                                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMPOSE_PROFILES`          | neither starts; a laptop has `database`, and production has `migrate` too                                                                                             |
| `DATABASE_PORT`             | a free port of `127.0.0.1`; a laptop has a fixed one, which `up`, `psql` and the `.env` files name                                                                    |
| `POSTGRES_PASSWORD`         | `postgres`. The URLs of the stack follow it. Postgres reads it only when it makes the volume, and `up` has `postgres`, so a laptop leaves it unset                    |
| `MIGRATE_IMAGE`             | Compose builds the image                                                                                                                                              |
| `BACKEND_CONNECTION_STRING` | the backend gets the URL of `database`, built or from an image; a test sets it to a database of a shared server. The name starts as the other variables of the app    |
| `MIGRATE_CONNECTION_STRING` | `migrate` gets the URL of `database`                                                                                                                                  |
| `MIGRATE_REQUIRED`          | the backend also starts after a `migrate` that failed. Production sets `true`, with `migrate` in `COMPOSE_PROFILES`: Compose refuses `true` while that profile is off |

One database has two addresses. A process of this machine, such as `prisma migrate` or `psql`, uses `127.0.0.1:<port>`, which is in each `.env`. In a container that is the container itself, so both parts of the backend have a `CONNECTION_STRING` with `database:5432` and the password of `POSTGRES_PASSWORD`, and `environment` wins over the env file. To give `serve` or a test another database, set `BACKEND_CONNECTION_STRING` in the root `.env` or in the shell: the `.env` of the app has no effect on it.

The backend waits until `database` is healthy and `migrate` has ended, each only when its profile is on. A `migrate` that failed stops the start only when `MIGRATE_REQUIRED` is `true`; without it, Compose starts the backend with a warning.

### Versions that the prisma generator writes

`prisma`, `@prisma/client` and `@prisma/adapter-pg` have one exact version, 7.10.1, in `appPackageVersions`. The `latest` tag of `prisma` is a release candidate of 8 (8.0.0-rc.34 on 2026-11-18) while the other two are at 7.10.1, so no version comes from `latest`, and a test checks that the three are equal and stable.

### Migrations

Write each migration with `npx nx run @acme/db:migrate:create --name <name>`, the first one too. It writes the diff from the migrations to the schema into `migrations/<time>_<name>/migration.sql` (see [Check the migrations](#check-the-migrations)). Read the SQL, and edit it before `deploy` when it can fail on a table with rows. `migrate:check` runs before `typecheck`, so the `typecheck` of the package fails when the migrations do not build the schema (commit 19a4bd37). Apply a migration with `nx run @acme/db:deploy`, or with the image. `migrate dev` needs a TTY, so an agent does not run it, and nothing runs `migrate reset` on a shared database.

### Errors of the prisma generator

| Error                                                                                                        | When                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api has no src/server.ts with the line …, so it is not a node-app. Run …`                              | `--backend` names a project that `node-app` did not write                                                                                                                                                                                                                                                                                |
| `The build target of apps/backend has the executor …, so the generator does not know …`                      | `--backend` names a backend whose `build` has no executor, or one that `node-app` never writes. The message names the way out, `node-app apps/backend --bundler=…`                                                                                                                                                                       |
| `The database "Evidence" is not a lowercase name that starts with a letter …`                                | `--database` has another character than `a-z`, `0-9`, `_` and `-`, does not start with a letter, or is longer than the 63 bytes of a Postgres identifier                                                                                                                                                                                 |
| `packages/db already has the database "meddit" on the local Postgres, and the up …`                          | a new db package, with no `--database` or with a name that is taken, would get the database of another one. Give it its own with `--database`                                                                                                                                                                                            |
| `packages/db has a prisma.config.ts and no package.json, so a new db package would …`                        | the run would write a new db package over the files of one. Give the folder a `package.json` with the name that the message gives, or give another directory                                                                                                                                                                             |
| `compose.yml runs the Postgres of the workspace on port 5435, and --port is 5440. …`                         | the workspace has one server for all db packages. Leave out `--port`                                                                                                                                                                                                                                                                     |
| `The service "database" of compose.yml has no ports entry such as …`                                         | the service has no `ports`, and the run makes a new db package, so it needs the port of the server. Give the service an entry `'127.0.0.1:<port>:5432'`                                                                                                                                                                                  |
| `The service "database" of compose.yml has the ports "${PORT}:5432", which …`                                | the same run, and the entries that answer on `127.0.0.1` (no host address, `0.0.0.0` or `127.0.0.1`) give 5432 of the container no single fixed port: there is none, a variable with no value in the root `.env.example` or `.env` and no default, a range, no host port, or two ports. The short and the long form of Compose both work |
| `compose.yml is not valid YAML: …`                                                                           | the message ends with the one of the YAML parser                                                                                                                                                                                                                                                                                         |
| `compose.yml cannot get the service database, because it has a volume database that prisma did not write. …` | the volume `database` of `compose.yml` has keys of its own, or another service mounts it. Add the service by hand, with a volume of another name                                                                                                                                                                                         |
| `Neither the up target of packages/db nor packages/db/.env.example has a CONNECTION_STRING …`                | `--backend`, `--database` or `--port` on a db package that is there, and its database is not known. Put its `CONNECTION_STRING` into `.env.example`                                                                                                                                                                                      |
| `packages/db already belongs to @acme/other.`                                                                | `directory` holds another package                                                                                                                                                                                                                                                                                                        |
| `apps/backend/src/server.ts has no "import './startup.ts';", so the …`                                       | a backend file lost the line that the wiring changes                                                                                                                                                                                                                                                                                     |

### Test the prisma generator

In a workspace from the published preset (`npx create-nx-workspace@latest acme --preset=@zukhruf/nx --pm=npm --nxCloud=skip --aiAgents=none --license=MIT --copyrightHolder=Acme --repository=https://github.com/acme/source`): `node-app apps/backend`, the 4 commands of [Add a db package](#add-a-db-package), and `npx nx run-many -t typecheck lint test build`. Then add a model and a first migration, build `Dockerfile.migration`, and run its container against a new `postgres:18-alpine`: `prisma migrate deploy` applies the migration. On 2026-11-18 each step passed, and the backend image served `/api/healthz` with one database session and stopped at start with a wrong password.

The decisions are in [ADR 0012](./docs/adr/0012-the-prisma-generator-writes-a-postgres-db-package-and-wires-a-backend.md). The backlog item is #4604.

## auth generator

`auth` adds better-auth to a node-app and to the db package that the prisma generator wired into it. meddit needs sign-in, and text2sql, thing and blackboard each set better-auth up by hand (#4719).

### Add sign-in to a backend

```sh
npx nx g @zukhruf/nx:auth --backend apps/backend --db packages/db
```

After the install, the generator runs `nx run @acme/backend:auth:generate`, which writes the models of better-auth into `packages/db/models/auth.prisma`. Then write the first migration (see [Migrations](#migrations)) and run `npx nx run @acme/backend:auth:check`.

### Add sign-in to a paired web app

```sh
npx nx g @zukhruf/nx:auth --backend apps/backend --db packages/db --web apps/web
```

Pair the web with the backend first. `apps/web/src/auth-client.ts` then exports `authClient`, which calls `/api/auth` on the page origin: the Vite proxy in development, the backend in production. The backend trusts the two origins that the browser sends in development: `http://localhost:5173` (`nx run @acme/web:dev`) and `https://web.acme.localhost` (`nx run @acme/web:portless`). If your portless proxy uses another TLD or a prefix, add that origin to `ALLOWED_ORIGINS` in `apps/backend/.env`; better-auth answers any other origin with 403 `INVALID_ORIGIN`.

In every setup, better-auth builds its links (email verification, password reset) on the host of the page that asked for them when that host is in `ALLOWED_ORIGINS`, so a link opened from the Vite dev server, from portless or from the deployed app signs in that same page. A request from any other host gets `BETTER_AUTH_URL`. better-auth refuses an empty `allowedHosts`, so `ALLOWED_ORIGINS` names at least one origin; the dokploy generator sets the public origin.

### Require a session

The generator protects no route; your route modules and router choose. On the backend, list `signedIn` from `src/session.ts`. A request without a session gets 401 (`UnauthenticatedError` of [`@zukhruf/authentication`](../authentication/README.md)), and the route reads the session on `c.var.session`:

```ts
// apps/backend/src/routes/me.route.ts, added to the route list of app.ts
import type { Hono } from 'hono';

import { signedIn } from '../session.ts';

export default function (app: Hono): void {
  app.get('/me', signedIn, (c) => c.json(c.var.session.user));
}
```

`signedIn` loads `startup.ts` on the first request, so `app.ts` itself opens no database connection. In the web, give each page behind sign-in the loader from `src/session.ts`, with the path of your sign-in page:

```ts
// apps/web/src/main.tsx
import { signedInLoader } from './session.ts';

const router = createBrowserRouter([
  {
    path: '/cases',
    loader: signedInLoader({ signIn: '/sign-in' }),
    Component: Cases,
  },
]);
```

A visitor without a session lands on `/sign-in?redirectTo=%2Fcases`. After you add better-auth's two-factor plugin, pass `{ twoFactor: true }` to `requireSession` in the backend's `src/session.ts`, and `twoFactorSetup` to `signedInLoader`; both are type errors before the plugin is there.

### Signature of the auth generator

```ts
// @zukhruf/nx:auth
interface AuthOptions {
  backend: string; // the project root of a node-app, for example apps/backend
  db: string; // the project root of a db package, for example packages/db
  web?: string; // the project root of a react-app, for example apps/web
}
```

### What the auth generator writes

| File                                        | Content                                                                                                                                                                                                                                                  |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<backend>/src/auth.ts`                     | `createAuth({ prisma, secret, baseURL, trustedOrigins })`: better-auth on `prismaAdapter` with `emailAndPassword`; `baseURL` is `{ fallback, allowedHosts }`; it reads no environment; only when missing                                                 |
| `<backend>/src/session.ts`                  | `export const signedIn = requireSession(sessions)` from `@zukhruf/authentication/hono`; `sessions` loads `startup.ts` on the first request and has the type of the app's session; only when missing                                                      |
| `<backend>/src/auth.cli.ts`                 | `export const auth` for the better-auth CLI, on `createPrisma` with no connection and placeholder secret and URL; it imports no `env.ts` and no `startup.ts`; only when missing                                                                          |
| `<backend>/src/routes/auth.route.ts`        | `GET` and `POST` `/api/auth/*` to `auth.handler`; the handler loads `startup.ts` on the first request, so `app.ts` itself opens no database connection; only when missing                                                                                |
| `<backend>/src/app.ts`                      | the mount of the auth route, before the UI mount of pair and before `notFound`                                                                                                                                                                           |
| `<backend>/src/startup.ts`                  | `export const auth = createAuth(...)` on the app's client, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` and `ALLOWED_ORIGINS`; in every setup, `baseURL` is the host of an allowed origin, else `BETTER_AUTH_URL`                                             |
| `<backend>/src/env.ts`                      | `BETTER_AUTH_SECRET: z.string().min(32)` and `BETTER_AUTH_URL: z.url()`                                                                                                                                                                                  |
| `<backend>/src/testing/server.ts`           | `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` for the server of the tests; only when the file is there                                                                                                                                                      |
| `<backend>/.env.example`, `.env`            | `BETTER_AUTH_SECRET=` and `BETTER_AUTH_URL=http://localhost:<PORT>`; `.env` gets a random 43-character secret; a key that is there keeps its value                                                                                                       |
| `<backend>/package.json`                    | `better-auth` and `@zukhruf/authentication` in `dependencies`; the `auth:generate` and `auth:check` targets                                                                                                                                              |
| `<web>/src/auth-client.ts`                  | with `--web`: `export const authClient = createAuthClient()` from `better-auth/react`, with no `baseURL`; only when missing                                                                                                                              |
| `<web>/src/session.ts`                      | with `--web`: `signedInLoader(options)`, a loader that calls `requireSession(authClient, request, options)` of `@zukhruf/authentication/react-router`; only when missing                                                                                 |
| `<web>/package.json`                        | with `--web`: `better-auth` and `@zukhruf/authentication` in `dependencies`; a `react-router` below 8.5.2 becomes 8.5.2, the peer range of `@zukhruf/authentication`                                                                                     |
| `<backend>/.env.example`, `.env`            | with `--web`: `http://localhost:5173` and `https://<portless name>.localhost` added to `ALLOWED_ORIGINS`, after the origins that are there                                                                                                               |
| `<db>/models/auth.prisma`                   | a one-line placeholder, which the CLI fills; without it the CLI writes a second generator and datasource, and `prisma generate` fails with P1012; only when missing                                                                                      |
| `infra/src/environments/production/main.tf` | when the dokploy generator wrote the infra: `BETTER_AUTH_SECRET = random_password.better_auth.result` and `BETTER_AUTH_URL = "https://${local.host}"` above the marker of the `env` map of `module "stack"`; only when `BETTER_AUTH_SECRET` is not there |
| `infra/src/environments/production/auth.tf` | when the dokploy generator wrote the infra: `random_password.better_auth`, 64 characters, no special characters, with `prevent_destroy`, because a new secret signs every user out; only when missing                                                    |

At the root: the CLI `auth` in `devDependencies`. The generator writes no migration. A second run adds each dependency and target that is missing, and one that is there stays, except a `react-router` below 8.5.2. A repo without `module "stack"` in `infra/src/environments/production/main.tf` gets no file in `infra/`.

### What the auth targets run

Both run in the backend root with `NODE_OPTIONS=--conditions=development`, so jiti loads the source of the db package, and with `NODE_ENV=production`, as every target: `auth.cli.ts` passes a throwaway secret of 32 or more characters, so better-auth never meets its default secret, which it refuses under production. Both depend on `^generate`, because that source imports the generated client.

- `auth:generate`: `npx auth generate --adapter prisma --config src/auth.cli.ts --output <db>/models/auth.prisma --yes`, then `nx run <db>:generate`. Run it after you add a plugin to `createAuth`.
- `auth:check`: `npx auth check schema --config src/auth.cli.ts`. It only reads. It exits 1 when the generated client misses a table or column of the plugins, and 2 when it cannot load the config.

### Versions that the auth generator writes

`better-auth` and `auth` have one exact version in `appPackageVersions`, and a test checks that they are equal. `@zukhruf/authentication` gets the version of this package, as every zukhruf package has the same version.

### Errors of the auth generator

| Error                                                                                                                                                                                                                                                                                   | When                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `apps/api has no src/server.ts with the line …, so it is not a node-app. Run …`                                                                                                                                                                                                         | `--backend` names a project that `node-app` did not write                                         |
| `apps/backend/.env.example has no line PORT=<number>, so the port of the …`                                                                                                                                                                                                             | `--backend` names an app whose `.env.example` has no `PORT`                                       |
| `packages/db has no prisma.config.ts and createPrisma, so it is not a db package. Run …`                                                                                                                                                                                                | `--db` names a project that `prisma` did not write                                                |
| `apps/backend/src/startup.ts does not create the client of @acme/db. Run @zukhruf/nx:prisma …`                                                                                                                                                                                          | the prisma generator did not wire the db into this backend                                        |
| `apps/web has no vite.config.ts, so it is not a react-app. Run …`                                                                                                                                                                                                                       | `--web` names a project that `react-app` did not write                                            |
| `infra/src/environments/production/main.tf calls module "stack" but its env has no "# Generators add env keys above this line.", so the generator cannot add BETTER_AUTH_SECRET = … and BETTER_AUTH_URL = …. Add the two lines to env, or put the marker back as the last line of env.` | the repo removed the marker from the `env` map of the module call, and the two keys are not there |

### Test the auth generator

After the steps of [Test the prisma generator](#test-the-prisma-generator) up to `run-many`: run `auth --backend apps/backend --db packages/db`, then check that `auth:check` exits 0, that `run-many -t typecheck lint build test` passes, and that a second run changes no file. On 2026-11-19 each step passed. The production bundle on a `postgres:18-alpine`, with the schema from `prisma migrate diff`, answered `POST /api/auth/sign-up/email` with 200.

For `--web`, also run `react-app apps/web` and `pair` before prisma, and `auth` with `--web apps/web`. Start `serve` of the backend and `dev` of the web, then send `POST http://localhost:5173/api/auth/sign-up/email` with `Origin: http://localhost:5173`: it answers 200, and with another origin 403. Repeat on `https://web.acme.localhost` under the `portless` target. On 2026-11-19 each step passed, and `authClient.signUp.email` in Chromium answered 200.

For the guards, add a route that lists `signedIn`: `GET` it without a cookie (401), then after sign-in (200). On 2026-11-19 both answers were right, through the Vite dev server, and a verification link opened through the Vite dev server and through portless signed in the page on that origin.

The decisions are in [ADR 0014](./docs/adr/0014-the-auth-generator-adds-better-auth-to-a-backend-and-its-db-package.md). The backlog item is #4719.

## dokploy generator

`dokploy` writes the GitOps delivery of a node-app on Dokploy: an OpenTofu project in `infra/` whose `main.tf` calls zukhruf's [`dokploy-stack` module](./opentofu/dokploy-stack/README.md) to store the root `compose.yml` in Dokploy with the env of production, and the workflows that build the images, apply the stack and roll it out. It writes no compose file of its own ([ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)). text2sql (v2, authx) and whatisgoingon hold copies, and meddit is the third repo, so the shape moves here (#4603). The workflows call zukhruf's kit at `@main`: the reusable `tofu-apply.yml`, and the `dokploy-deploy` and `wait-for-health` actions. The module call follows `main` too.

It needs [the service of the app](#the-service-of-a-backend) in `compose.yml`, and with `--database` [the services of the database](#the-services-of-the-database), so run `node-app` and `prisma` first.

The generator writes each file only when it is missing, and never deletes one: after the first run, every file is the repo's (ADR 0015). A rerun adds the route in `compose.yml`, the lines of `.prettierignore`, `.nxignore`, `.dockerignore` and the `nx.json` plugin entry that are missing, and changes nothing else.

```hcl
module "stack" {
  source = "git::https://github.com/JanuaryLabs/zukhruf.git//packages/nx/opentofu/dokploy-stack?ref=main"

  name         = "acme"
  description  = "acme at acme.<server ipv4>.sslip.io - managed by OpenTofu"
  app          = "backend"
  compose_file = file("${path.module}/../../../../compose.yml")
  database     = { role = "acme" }
  registry     = { username = "octocat", password = var.ghcr_pull_token }

  env = {
    COMPOSE_PROFILES         = "backend,database,migrate"
    BACKEND_IMAGE            = "ghcr.io/octocat/acme-backend:latest"
    BACKEND_ENV_FILE         = ".env"
    MIGRATE_IMAGE            = "ghcr.io/octocat/acme-migrate:latest"
    MIGRATE_REQUIRED         = "true"
    TRAEFIK_NETWORK          = "dokploy-network"
    TRAEFIK_NETWORK_EXTERNAL = "true"
    PUBLIC_HOST              = local.host
    ALLOWED_ORIGINS          = "https://${local.host}"
    # The environment on each log event of the app.
    DEPLOYMENT_ENVIRONMENT = "production"
    # Generators add env keys above this line.
  }
}
```

`env` is the configuration of `compose.yml` in production: Dokploy writes it to `.env` beside the file. The services that run are the profiles of `COMPOSE_PROFILES`; a service of your own joins them by its name. Without `--database`, the profiles `database` and `migrate` and the two `MIGRATE_` keys are not there; an app whose database runs elsewhere gets its URL as `BACKEND_CONNECTION_STRING`. While the service of the app waits for `database`, and `main.tf` has neither a database nor that key, `dokploy` prints one next step that names both ways. One stack has one public app: a run for a second app stops. The local telemetry is off, and `OTEL_EXPORTER_OTLP_ENDPOINT` names the real backend when you add it.

A key that the app needs goes into `env` too; the app reads it, because `BACKEND_ENV_FILE` names that `.env`. A secret is a sensitive variable in `variables.tf`, fed by `TF_ENV` in `deploy.yml` and by `infra/.env` for a local preview.

### Deliver a backend

```sh
npx nx g @zukhruf/nx:dokploy --api apps/backend --owner <github-owner>
npx nx run @acme/infra:typecheck
```

With Postgres, a Prisma package, a private GHCR and a DNS name:

```sh
npx nx g @zukhruf/nx:dokploy --api apps/backend --owner Phi-Science \
  --database packages/db --registryUser <github-user> --host app.example.com
```

Then add the repository secrets `TF_ENCRYPTION_PASSPHRASE`, `DOKPLOY_API_KEY` and `HCLOUD_TOKEN`, and `GHCR_PULL_TOKEN` with `--registryUser`. A push to `main` runs CI, and a green CI run deploys.

### Signature of the dokploy generator

```ts
// @zukhruf/nx:dokploy
interface DokployOptions {
  api: string; // the project root of a node-app
  owner: string; // the GitHub owner; the images are ghcr.io/<owner, lowercase>/<name>-<app>
  name?: string; // the Dokploy project and the image prefix; the workspace scope
  dokployHost?: string; // https://dokploy.limerence.sh/api
  server?: string; // the Hetzner server that runs Dokploy: limerence-dokploy
  host?: string; // a DNS name in a Hetzner zone; without it, <name>.<server ipv4>.sslip.io
  zone?: string; // the Hetzner zone of host: host without its first label
  database?: string; // the project root of a Prisma package: production runs the services database and migrate
  registryUser?: string; // the GitHub user of GHCR_PULL_TOKEN: adds a Dokploy registry for private images
}
```

### What the dokploy generator writes

| File                                            | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/project.json`                            | `@<scope>/infra`; `@zukhruf/nx/opentofu` gives its targets, and the generator lists that plugin after `@zukhruf/nx/format` in `nx.json`                                                                                                                                                                                                                                                                                                                                                                                                             |
| root `compose.yml`                              | the route of the app, in the part `backend-build-off` of its service, and the network `traefik`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `infra/.env.example`, `infra/.gitignore`        | `NODE_ENV=production`, the secrets of a local run, `TF_VAR_dokploy_api_key=${DOKPLOY_API_KEY}` (and `TF_VAR_ghcr_pull_token`); the plaintext backups, `.terraform/` and `tfplan`                                                                                                                                                                                                                                                                                                                                                                    |
| `src/environments/production/*.tf`              | `versions`, `backend` (local, the encrypted state committed), `encryption` (pbkdf2 and aes_gcm, enforced), `providers`, `dns`, `main` (the module call; `registry` is its input), `outputs` (`dokploy_api`, `compose_id`, `host`), `variables`                                                                                                                                                                                                                                                                                                      |
| `.terraform.lock.hcl`                           | the providers for `linux_amd64` and `darwin_arm64`, `hashicorp/random` always, because the module requires it, so `typecheck` (`-lockfile=readonly`) passes on CI and a Mac                                                                                                                                                                                                                                                                                                                                                                         |
| `.prettierignore`, `.nxignore`, `.dockerignore` | lines added when missing: `.terraform`, `tfplan` and the state for Prettier; the state for Nx, so the state commit of an apply makes no project affected; `**/.terraform` for Docker, so the provider caches stay out of the build context                                                                                                                                                                                                                                                                                                          |
| `.github/workflows/deploy.yml`                  | `env: NODE_ENV: production` at workflow level; gate (`tested-commit`, `affected-range` since the last deploy, `affected-projects`), image (`ghcr-image`, a matrix: the app and `migrate`), promote to `:latest` (`ghcr-promote`), infra (`tofu-apply.yml`), release (`dokploy-deploy`, `wait-for-health`)                                                                                                                                                                                                                                           |
| `.github/workflows/check-and-test.yml`          | the workflow `Check and test`, on which `deploy.yml` starts; `env: NODE_ENV: production` at workflow level; the `check-and-test` job names the `nx-cache` environment on a push (`deployment: false`), and its setup-workspace gets `nx-cache-server` and `nx-cache-token`, so the job reads and writes the shared remote cache ([The shared remote cache in CI](#the-shared-remote-cache-in-ci)); OpenTofu in the background, `affected-range`, then `nx affected -t lint typecheck test build` beside `sync:check`, `prettier --check` and zizmor |
| `.github/zizmor.yml`                            | tags and `@main` allowed (`ref-pin`), and the `workflow_run` of `deploy.yml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

In `compose.yml`, the part `backend-build-off` gets `networks: [default, traefik]` and the Traefik labels: `web` redirects to `websecure`, which has the certificate of Let's Encrypt and sends `PUBLIC_HOST` to the port of the app. The root of the file gets the network `traefik`:

```yaml
networks:
  traefik:
    external: ${TRAEFIK_NETWORK_EXTERNAL:-false}
    name: ${TRAEFIK_NETWORK:-${COMPOSE_PROJECT_NAME}_traefik}
```

A laptop extends the other part, so its service is the same as before. A network `traefik` of the file that is there stays. Labels and networks of your own go on the service `backend`, where Compose adds them to those of the part.

The labels read `PUBLIC_HOST` from the env of production, and `database` and each URL read `POSTGRES_PASSWORD`, which the module makes. The module also writes a `CONNECTION_STRING` with the host `postgres`, for the repos that still have `infra/compose.dokploy.yml`: no service of `compose.yml` reaches it, because `environment` wins over the env file. A plan refuses a `${NAME}` that has no default and that the env does not have. `database` publishes its port on `127.0.0.1` of the server too, a free one, which no other machine reaches. Each variable refuses an empty value, because CI renders an unset secret as `""`. The stack has no `terraform_data` deployment: the release job deploys after a new image, after an apply that changed the stack, and while the infra project is affected since the last successful deploy, and it checks the build sha only after a new image. `.prettierignore` gets `.terraform`, `tfplan` and the state.

### Errors of the dokploy generator

| Error                                                                                                                    | When                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/backend has no Dockerfile, so it is not a node-app. Run …`                                                         | `--api` names a project that `node-app` did not write                                                                                                                                               |
| `apps/backend/.env.example has no line PORT=<number>, so the port of the …`                                              | `--api` names an app whose `.env.example` has no `PORT`                                                                                                                                             |
| `packages/db has no Dockerfile.migration, so it is not a Prisma package. Run …`                                          | `--database` names a project that `prisma` did not write                                                                                                                                            |
| `compose.yml has no service backend with the part backend-build-off, as node-app writes it for apps/backend, …`          | the root has no `compose.yml`, the app has no service in it, or a service of that name is your own. Run `node-app` again, after you give your own service another name                              |
| `The service backend of compose.yml does not wait for a service migrate that builds packages/db/Dockerfile.migration, …` | `--database` names a package that `prisma` did not connect to the app. Run `prisma` with `--backend`                                                                                                |
| `The service backend-build-off in compose.yml has no environment.CONNECTION_STRING of its own, …`                        | `--database`, and that part, or `migrate-build-off`, has no URL, or only the bare name, as before 0.8.846. Give it the URL of `backend-build`, or of `migrate-build`                                |
| `The service admin-build-off in compose.yml already has the Traefik routers of the stack acme, …`                        | an earlier run made another app the public one. The message says how to change it                                                                                                                   |
| `The labels of the service backend-build-off in compose.yml are not the ones that dokploy writes. …`                     | the part has `labels` or `networks` of your own, or those that an earlier run wrote with another `--name` or port. Delete those of the earlier run, and move only your own to the service `backend` |
| `compose.yml has no place for the networks and labels of backend-build-off, …`                                           | the part has an anchor or a merge key, or the `networks` of the file are no map. The message has the keys to write by hand                                                                          |
| `The zone "example.com" needs a host in it.`                                                                             | `--zone` without `--host`                                                                                                                                                                           |
| `The host "app.example.org" is not a name in the zone "example.com".`                                                    | `--host` outside `--zone`                                                                                                                                                                           |
| `The name "My App" is not a lowercase name that starts with a letter.`                                                   | `--name`, or the scope, is not a lowercase name                                                                                                                                                     |

### Test the dokploy generator

After the steps of [Test the app generators](#test-the-app-generators), run `prisma` and then `dokploy` with `--database`, `--registryUser` and no `--host`, then `npm install`, `npx nx sync`, `npx nx run @acme/infra:typecheck`, `actionlint .github/workflows/*.yml`, `npx nx run-many -t typecheck lint`, `npx prettier --check .`, and `docker compose config`. actionlint 1.7.12 does not know the `parallel:` step of `check-and-test.yml`, which GitHub runs. On 2026-11-18 each passed, also after a run with `--host` and no `--database` or `--registryUser`; after that, two runs with the first options passed again, and the second of them changed no file.

The decisions are in [ADR 0011](./docs/adr/0011-the-dokploy-generator-writes-the-gitops-delivery-of-a-node-app.md) and [ADR 0015](./docs/adr/0015-an-opentofu-module-of-zukhruf-holds-the-dokploy-delivery-and-the-dokploy-generator-writes-infra-once.md). That production runs `compose.yml` is decision 11 of [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md). The backlog items of the dokploy generator are #4603, #4733 and #11645.

## npm-release generator

`npm-release` writes the CI and the npm release of a repo of libraries. The preset writes only root files, and `dokploy` writes CI only for a deployed backend, so a repo of libraries had no release. elt, sdk-it, deepagents and zukhruf held copies of the same workflows, so the shared parts move here ([ADR 0031](./docs/adr/0031-the-npm-release-generator-writes-the-ci-and-the-npm-release-of-a-library-repo.md), #7081). The workflows call zukhruf's actions at `@main`.

The generator takes no options. A value that differs between the copies (an extra target, an exclude, a setup tool, a job) has one repo behind it, so the repo edits its own file. Each file is written only when it is missing, and the repo owns it afterwards; a second run changes nothing.

### Release a library repo

```sh
npx nx g @zukhruf/nx:npm-release
```

Then do what only the owner can do; the generator checks none of it:

- Add the repository secret `NPM_ACCESS_TOKEN`: a granular npm token that can publish the scope.
- Own the npm organization (or user) of the scope, `@acme` for `@acme/source`.
- For the shared Nx cache, the variable `NX_SELF_HOSTED_REMOTE_CACHE_SERVER` and the secret `NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN` ([The shared remote cache in CI](#the-shared-remote-cache-in-ci)). Without them, `setup-workspace` runs with no cache.

A push to `main` then releases each package with the tag `npm:public`, which Nx gives each package that is not private. A public repo publishes with provenance; a private repo publishes without it, because npm refuses provenance from a private repo.

### Signature of the npm-release generator

```ts
// @zukhruf/nx:npm-release
export default function npmReleaseGenerator(tree: Tree): Promise<void>; // no options
```

### What the npm-release generator writes

| File                                   | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/release.yml`        | on each push to `main`, never cancelled: `setup-workspace` with the npm registry, `npm whoami`, `nx-release-version`, `release-tag` and `nx-release-publish` with `NPM_ACCESS_TOKEN`                                                                                                                                                                                                                                                                                                                                                                                          |
| `.github/workflows/check-and-test.yml` | the workflow `Check and test`, on pull requests and pushes to `main`: the `nx-cache` wiring of [The shared remote cache in CI](#the-shared-remote-cache-in-ci), `affected-range` (the base is the last green run, never a release tag), then `nx affected -t lint typecheck test build` beside `sync:check`, `prettier --check` and zizmor; no `NODE_ENV`. A run started by hand (`workflow_dispatch`) is a full run, as zukhruf's root ADR 0015 decides: `nx run-many` on every project with `NX_SKIP_NX_CACHE=true`, no `affected-range`, in a concurrency group of its own |
| `.github/zizmor.yml`                   | tags and `@main` allowed (`ref-pin`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `nx.json`                              | `"extends": "@zukhruf/nx/release.json"`, the [release configuration](#release)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

When `check-and-test.yml` is there, for example from `dokploy`, the generator keeps it.

### Errors of the npm-release generator

| Error                                                   | When                                                                                                             |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `nx.json has a "release" key, which hides …`            | `nx.json` has its own `release` block: Nx's `extends` is a shallow merge, so the key would hide the shared block |
| `nx.json has "extends": "…", and Nx extends one file …` | `nx.json` extends another file                                                                                   |

Remove the key and run the generator again. An `extends` of `@zukhruf/nx/release.json` is no error.

## dataset generator

`dataset` writes a dataset project that is a Hugging Face dataset from its first commit: the tag `type:dataset`, so the [dataset area](#dataset) checks it, and a card whose one config names a data file for each split, so the check passes before the first row (#9426, [ADR 0037](./docs/adr/0037-a-dataset-project-gets-a-dataset-target-that-checks-its-folder-against-its-card.md)). The project is named `<name>-dataset`, the form that `no-untagged-dataset` of `@zukhruf/eslint` reads as a dataset.

### Add a dataset project

```sh
npx nx g @zukhruf/nx:dataset pages
npx nx run pages-dataset:dataset
```

The target exits 0 on the new folder. Append rows to `data/<split>.jsonl`, one JSON object per line. `load_dataset` of Hugging Face datasets reads the folder once every split has a row: it takes the columns from the rows, so an empty split stops it (datasets 5.2.0).

### Signature of the dataset generator

```ts
// @zukhruf/nx:dataset
interface DatasetOptions {
  name: string; // the short name, for example pages; the project is pages-dataset
  directory?: string; // packages/<name>-dataset
  config?: string; // <name>: the config_name of the one config
  splits?: string; // train,validation,test: the split names of datasets.Split
  tags?: string; // more Nx tags, separated by commas; type:dataset is always written
}
```

The schema sets `additionalProperties: false`. The default splits are the names that datasets gives them; `dev` is only a file-name alias of `validation` there.

### What the dataset generator writes

| File                 | Content                                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `project.json`       | the name `<name>-dataset`, `projectType: library` and the tags, `type:dataset` first                                                |
| `README.md`          | the card, written by `DatasetCard` of `@zukhruf/hugging-face`: one config with `data_files` of `data/<split>.jsonl` for each split  |
| `data/<split>.jsonl` | empty. JSONL, because datasets' json builder reads it with no schema declared, a row is one line to append, and Git diffs it by row |

The card for `pages`:

```md
---
configs:
  - config_name: pages
    data_files:
      - split: train
        path: data/train.jsonl
      - split: validation
        path: data/validation.jsonl
      - split: test
        path: data/test.jsonl
---

# pages-dataset
```

It runs `init` first, which registers the dataset area in `nx.json`. A second run keeps the project as it is.

### Errors of the dataset generator

| Error                                                                                | When                                                                 |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `The name "Pages" is not lowercase words joined by dashes, …`                        | `name` is not lowercase words joined by dashes                       |
| `The name "pages-dataset" already ends in dataset; …`                                | `name` already holds the suffix that the project gets                |
| `The split "train" is given twice.`                                                  | `splits` names a split twice                                         |
| `… has the split "held-out", which datasets does not take as the name of a split: …` | a split name that datasets refuses, such as `held-out` or `my split` |
| `packages/pages-dataset already belongs to other.`                                   | `directory` holds another project                                    |

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-inferred-targets-not-copied-defaults.md): an inference plugin gives each project its format targets.
- [ADR 0002](./docs/adr/0002-a-check-never-writes.md): a check target never writes.
- [ADR 0003](./docs/adr/0003-which-roots-get-targets.md): the plugin gives targets to the projects of Nx, by the matcher of Nx (superseded in part by ADR 0035 for the workspace root).
- [ADR 0004](./docs/adr/0004-node-test-target-from-test-files.md): the plugin gives the test target to each project root that owns node:test files (superseded in part by ADR 0006 for the project roots, and for the default timeout by the owner, #4205, and by ADR 0023 for the cache).
- [ADR 0005](./docs/adr/0005-docker-tests-get-the-global-setup.md): a project with the tag test:docker gets the global setup of @zukhruf/testing (superseded by #7229: every project gets the same command; in part by ADR 0023 for the cache).
- [ADR 0006](./docs/adr/0006-lint-inputs-from-the-eslint-package.md): the plugin adds the packages of @zukhruf/eslint to the inputs of lint (superseded in part by eslint ADR 0036).
- [ADR 0007](./docs/adr/0007-opentofu-targets-from-environments-with-no-apply.md): an inference plugin gives each OpenTofu project its targets, and no apply target.
- [ADR 0008](./docs/adr/0008-prisma-targets-from-prisma-config-with-outputs-from-the-schema.md): an inference plugin gives each Prisma project its targets, with the outputs that the schema names (superseded in part by ADR 0019).
- [ADR 0009](./docs/adr/0009-a-preset-and-an-init-generator-start-a-repo-from-nothing.md): a preset and an init generator start a repo from nothing.
- [ADR 0010](./docs/adr/0010-the-app-generators-move-here-and-call-the-generators-of-nx.md): the app generators move here and call the generators of Nx (superseded in part by ADR 0019 and ADR 0022).
- [ADR 0011](./docs/adr/0011-the-dokploy-generator-writes-the-gitops-delivery-of-a-node-app.md): the dokploy generator writes the GitOps delivery of a node-app (decision 17 superseded by ADR 0015 for the files of `infra/`, and in part by ADR 0043).
- [ADR 0012](./docs/adr/0012-the-prisma-generator-writes-a-postgres-db-package-and-wires-a-backend.md): the prisma generator writes a Postgres db package and wires a backend (superseded in part by ADR 0019, ADR 0022 and ADR 0043).
- [ADR 0013](./docs/adr/0013-a-target-names-the-tools-it-needs-and-a-hook-checks-them-before-ci-runs-tasks.md): a target names the tools it needs, and a hook checks them before CI runs tasks (rejected by the owner, #4654).
- [ADR 0014](./docs/adr/0014-the-auth-generator-adds-better-auth-to-a-backend-and-its-db-package.md): the auth generator adds better-auth to a backend and its db package (proposed; superseded in part by ADR 0016).
- [ADR 0015](./docs/adr/0015-an-opentofu-module-of-zukhruf-holds-the-dokploy-delivery-and-the-dokploy-generator-writes-infra-once.md): an OpenTofu module of zukhruf holds the Dokploy delivery, and the dokploy generator writes infra once (superseded in part by ADR 0043).
- [ADR 0016](./docs/adr/0016-the-generated-code-reads-explicit-settings-and-never-nodeenv.md): the generated code reads explicit settings, and never NODE_ENV (superseded in part by ADR 0043).
- [ADR 0017](./docs/adr/0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md): Nx migrations bring a change of generated output to the repos that ran the generator before.
- [ADR 0018](./docs/adr/0018-migrate-check-diffs-the-migrations-on-a-shadow-database-that-it-makes.md): migrate:check diffs the migrations on a shadow database that it makes.
- [ADR 0019](./docs/adr/0019-a-task-that-reads-generated-code-runs-its-generator-first-and-hashes-its-output.md): a task that reads generated code runs its generator first and hashes its output.
- [ADR 0020](./docs/adr/0020-two-nightly-checks-run-the-generated-workspace-and-compare-an-upgraded-one-with-a-fresh-one.md): nightly checks run the generated workspace, compare an upgraded one with a fresh one, and build and run the images of generated apps.
- [ADR 0021](./docs/adr/0021-the-sdk-it-client-depends-on-its-backend-and-runs-after-the-builds-of-the-backends-dependencies.md): the sdk-it client depends on its backend and runs after the builds of the backend's dependencies.
- [ADR 0022](./docs/adr/0022-a-tsconfig-type-checks-every-generated-ts-file-and-typed-lint-has-no-default-project.md): a tsconfig type-checks every generated .ts file, and typed lint has no default project.
- [ADR 0023](./docs/adr/0023-the-test-target-is-cached-keyed-by-node-platform-cpu-and-docker-engine.md): the test target is cached, keyed by the Node version, the platform, the CPU type, the Docker engine and `NODE_OPTIONS`.
- [ADR 0024](./docs/adr/0024-the-local-nx-cache-is-capped-at-1-gb.md): the local Nx cache is capped at 1 GB.
- [ADR 0025](./docs/adr/0025-a-migration-and-the-dokploy-template-wire-ci-to-the-shared-nx-remote-cache.md): a migration and the dokploy template wire CI to the shared Nx remote cache.
- [ADR 0026](./docs/adr/0026-the-test-runner-starts-every-file-at-once-and-runs-the-tests-of-a-file-at-the-same-time.md): the test runner starts every file at once and runs the tests of a file at the same time.
- [ADR 0027](./docs/adr/0027-the-test-runner-runs-the-tests-that-failed-in-the-last-run-first-then-every-other-test.md): the test runner runs the tests that failed in the last run first, then every other test.
- [ADR 0028](./docs/adr/0028-the-library-generator-writes-a-node-package-whose-own-tsconfig-adds-what-node-needs.md): the library generator writes a Node package whose own tsconfig adds what Node needs.
- [ADR 0029](./docs/adr/0029-the-preset-asks-for-the-license-and-its-holder-and-init-writes-the-push-switch-only-when-asked.md): the preset asks for the license and its holder, and init writes the push switch only when asked.
- [ADR 0030](./docs/adr/0030-a-test-file-runs-on-a-permit-of-the-machine-that-its-run-lends-it.md): a test file runs on a permit of the machine that its run lends it.
- [ADR 0031](./docs/adr/0031-the-npm-release-generator-writes-the-ci-and-the-npm-release-of-a-library-repo.md): the npm-release generator writes the CI and the npm release of a library repo.
- [ADR 0032](./docs/adr/0032-the-preset-asks-for-the-repository-and-init-writes-it.md): the preset asks for the repository, and init writes it.
- [ADR 0033](./docs/adr/0033-the-preset-hooks-keep-a-repo-on-the-newest-release-and-guard-what-a-commit-message-releases.md): the preset hooks keep a repo on the newest release and guard what a commit message releases.
- [ADR 0034](./docs/adr/0034-api-extractor-writes-one-committed-api-report-for-each-types-entry-of-a-published-package.md): API Extractor writes one committed API report for each types entry of a published package.
- [ADR 0035](./docs/adr/0035-the-workspace-root-is-a-project-that-lints-the-files-no-other-project-holds.md): the workspace root is a project that lints the files no other project holds.
- [ADR 0036](./docs/adr/0036-a-claude-code-mod-project-gets-generate-typecheck-and-test-and-generate-asks-no-model.md): a Claude Code mod project gets `generate`, `typecheck` and `test`, and `generate` asks no model.
- [ADR 0037](./docs/adr/0037-a-dataset-project-gets-a-dataset-target-that-checks-its-folder-against-its-card.md): a dataset project gets a `dataset` target that checks its folder against its card.
- [ADR 0038](./docs/adr/0038-the-option-bun-of-the-test-area-gives-each-project-test-bun.md): the option `bun` of the test area gives each project `test-bun`.
- [ADR 0039](./docs/adr/0039-node-app-runs-a-bundle-or-the-source-in-the-image-by-the-option-bundler.md): node-app runs a bundle or the source in the image, by the option `bundler` (superseded in part by ADR 0043).
- [ADR 0040](./docs/adr/0040-a-test-compares-the-migrated-workspace-of-an-old-release-with-a-fresh-one-and-the-generators-keep-one-order-of-plugins.md): a test compares the migrated workspace of an old release with a fresh one, and the generators keep one order of plugins.
- [ADR 0041](./docs/adr/0041-a-named-test-file-narrows-test-bun-through-a-runner-that-node-starts.md): a named test file narrows `test-bun`, through a runner that Node starts; it supersedes ADR 0038 in part.
- [ADR 0042](./docs/adr/0042-node-app-writes-an-opentelemetry-start-and-node-loads-env-and-instrumentation-before-the-server.md): `node-app` writes an OpenTelemetry start, and Node loads `env.ts` and `instrumentation.ts` before the server (superseded in part by ADR 0043).
- [ADR 0043](./docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md): one compose file is the stack of a workspace, and an environment is a configuration of it; `node-app` writes its service into the file, serves the app in it under Compose watch and sends its logs by OTLP to the local telemetry, which it writes too, `prisma` writes `database` and `migrate`, and `dokploy` gives production the same file. Not built yet: the test harness that starts a stack (#11645).

**Copied code**

- [docs/copied-code.md](./docs/copied-code.md): each copy of code in this package, as the Rule of Three asks.
