# The lint plugins and parsers are dependencies, and the host owns seven peers

Tests changed on 2026-12-30 (#11966): of the tests of `drop-eslint-plugin-pins` five stay: a named import, an npm override, a required peer, the pin of a workspace package, and a second run. The others are deleted.

Status: Accepted 2026-12-25 (backlog #3751, #7487, #10188).

Decision-makers: Ezz, on 2026-12-25, for option A over option B. The question was "eslint class 6: who installs the lint plugins (nx ADR 0006)?", and his answer was "A: all 17". It reverses his own decision of 2026-10-30 on the React plugins in [ADR 0006 of @zukhruf/nx](../../../nx/docs/adr/0006-lint-inputs-from-the-eslint-package.md). The zukhruf session of 2026-12-25 gave the options and the evidence below.

`@zukhruf/eslint` had 24 peers, and 14 of them were optional. An optional peer is one flag for the whole package, but each export loads a different set of plugins. So each value of the flag was wrong for some host:

- A repo that uses only `zukhruf/tests` had to install each plugin of `base` (#3751).
- `eslint-plugin-package-json` was optional, and `@zukhruf/eslint/nx` always loads it. A host without it could not load its ESLint config (#7487). Nine more optional plugins had the same fault, each in one export.
- npm installs no peer with `legacy-peer-deps=true`. Each new plugin of a preset then stopped the update of such a host until a person added the plugin (#10188). deepagents and text2sql have that setting.
- A new major version of a plugin stopped `npm install` in each host that pinned the old one (#5061, #8848).

## Decision

Each lint plugin and each parser that an export of `@zukhruf/eslint` loads is a dependency of the package. There are 17. npm installs a dependency in each mode, so a host declares none of them.

Seven packages stay peers, because the host owns the one copy:

| Peer                              | Why the host owns it                                                                                                                                                                                                               | Optional |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `eslint`                          | The host runs it, and each rule runs inside that copy.                                                                                                                                                                             | no       |
| `typescript`                      | It is the compiler of the host.                                                                                                                                                                                                    | no       |
| `typescript-eslint`               | `flat/typescript` of `@nx/eslint-plugin` loads the host's copy and registers the plugin `@typescript-eslint`. `base` registers it too, and ESLint refuses two objects for one name: `Cannot redefine plugin "@typescript-eslint"`. | no       |
| `@nx/devkit`, `@nx/eslint-plugin` | A workspace has one version of Nx.                                                                                                                                                                                                 | yes      |
| `react`, `tailwindcss`            | Their version changes the lint result, and no source of the package imports them.                                                                                                                                                  | yes      |

**A host keeps a package that it uses itself.** An `eslint.config` that imports `jsonc-eslint-parser` needs it in its own devDependencies. text2sql and finetuning have such a config.

**`@eslint/js` stays in each host that has `@nx/eslint-plugin`.** `flat/javascript` and `flat/typescript` of Nx load it from the host. Nx 24.0.6 does not declare it at all, and Nx 24.1.1 declares it as an optional peer, which npm does not install. `init` of `@zukhruf/nx` keeps writing it.

The migration `drop-eslint-plugin-pins` of `@zukhruf/nx` removes the other pins from the root package.json of a host. It leaves the package.json of a project as it is. A next step names each pin there, but only when the root package.json has one too; `@eslint/js` beside `@nx/eslint-plugin` counts in neither. This decision is option A of the options below.

## Considered Options

- **B: only the plugins that `.` and `./nx` load become dependencies, and the plugins of the other subpaths stay optional peers.** It keeps the decision of 2026-10-30, and it installs less: 25 more lockfile entries, not 232, in a repo that has none of the optional plugins, and none, not 186, in a repo with the pins that `init` writes today. But seven plugins and the two of `modern-node` keep the false flag of #7487: `@zukhruf/eslint/react` fails to load until the host adds four packages. A new plugin of a subpath still stops a host with `legacy-peer-deps=true`, and a new major of `eslint-plugin-unicorn` still stops each host that pins the old one. @antfu/eslint-config and @sxzz/eslint-config also keep some framework plugins as optional peers, but both have `eslint-plugin-unicorn` and `@e18e/eslint-plugin` as dependencies, and B does not.
- **Keep the peers.** Each item above stays, and each new plugin is a hand edit in each host with `legacy-peer-deps=true`.
- **Load each config only when a host asks for it.** It closes #3751 alone. `extends: ['zukhruf/base']` also needs one plugin object that holds all configs.
- **Make each peer required.** npm then installs them, but not with `legacy-peer-deps=true`, and a new major still stops the hosts.
- **`typescript-eslint` as a dependency**, as the seven configs below have it. Those configs do not run beside Nx's presets. Here a second copy stops ESLint.

## Consequences

- **A host gets plugin versions that zukhruf did not test.** The ranges are the carets that the peers had. The tests of zukhruf prove only the versions in its own package-lock.json. The lockfile of a host keeps a version that is in the range; when it has none, npm takes the newest version that the range admits, not the version that zukhruf tested. On 2026-12-25 five of the 17 ranges admit a newer version:

  | Package                                            | Range   | In the lockfile of zukhruf | Newest in the range |
  | -------------------------------------------------- | ------- | -------------------------- | ------------------- |
  | `@eslint-react/eslint-plugin`                      | ^5.30.8 | 5.30.8                     | 5.30.10             |
  | `eslint-plugin-import-x`                           | ^4.19.0 | 4.19.0                     | 4.20.4              |
  | `eslint-plugin-better-tailwindcss`                 | ^4.11.0 | 4.11.0                     | 4.12.0              |
  | `eslint-plugin-package-json`                       | ^1.15.0 | 1.15.0                     | 1.15.1              |
  | `eslint-plugin-react-you-might-not-need-an-effect` | ^1.4.0  | 1.4.0                      | 1.4.1               |

  For example, text2sql has `@eslint-react/eslint-plugin` 5.30.6, which is below the range. Its next update takes 5.30.10, which requires `@typescript-eslint/utils` ^8.77.0, beside its `typescript-eslint` 8.74.0. So a changed rule can show first in the lint of a host. When a new plugin version breaks the lint of a host, the host has two remedies: pin the version from the table in `overrides` of its root package.json until the next `@zukhruf/eslint`, or wait for that release. #8848 moves the ranges next, so that zukhruf tests what a host gets.

- A host installs more. A repo with the pins that `init` writes today gets about 186 more lockfile entries, about 91 MB on Linux x64. The four React plugins bring 147 of these entries and 75 MB. A repo that has none of the ten optional plugins gets 232 more entries, about 110 MB. A repo that has the React plugins too gets 39 more, about 16 MB. The owner's rule is that install size is no argument on a development machine or a server.
- `eslint-plugin-better-tailwindcss` has `tailwindcss` as a required peer, so npm installs `tailwindcss` (0.9 MB) in a repo that has no Tailwind. It does not with `legacy-peer-deps=true`. On 2026-12-25, 11 of 17 hosts had no `tailwindcss` in their lockfile.
- A host that pins an old version of a plugin gets a second copy, not an error. That matters only when the host registers the same plugin itself, and none of the 17 hosts does.
- A new plugin or a new major of a plugin is a change of this package alone: no `packageJsonUpdates` entry and no pin in the generators of `@zukhruf/nx`.
- `tools/peer-dependencies` still checks the peers that stay.
- The lint inputs of `@zukhruf/nx` hold as before: npm's lockfile links dependencies as it links peers.

## Confirmation

- `src/exports.test.ts` loads each export in a process of its own and reads each package that the source of `@zukhruf/eslint` imports. Each one must be a dependency or one of five peers of the host. With the manifest before this decision, the test failed for all seven exports, and the failures named the 17 packages.
- The tests of `drop-eslint-plugin-pins` cover each reason that a pin stays. On 2026-12-25 the migration ran on copies of the manifests and lockfiles of the 17 hosts. 15 of them have `@zukhruf/nx`, so `nx migrate` reaches them, and it removes 109 pins there. finetuning (4 pins) and blackboard (6 pins) do not have it, so a person removes their pins. The migration kept `@eslint/js` in the 16 hosts with Nx, and `jsonc-eslint-parser` in text2sql and finetuning.
- A probe with ESLint 10.16.0 and `@nx/eslint-plugin` 24.1.1 gave the error above for a second `@typescript-eslint` object, and none for the same object.
- The lockfile entries are a walk of `package-lock.json` at feec39bac from the ten optional plugins, without what `@zukhruf/eslint`, `@nx/devkit` and `@nx/eslint-plugin` already reach. `du` gave the size. The numbers for a repo with the pins of `init` are the same walk at 0d624579b, without what `@e18e/eslint-plugin`, `eslint-plugin-unicorn` and `eslint-plugin-package-json` already reach. No `npm install` ran, so what npm writes is not proven.
- The leading shared configs, read from the npm registry on 2026-12-25, all have their base plugins as dependencies. They do not agree on a plugin that one part of the config needs:

| Config                              | Base plugins | A plugin of one part                                                                           |
| ----------------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| @antfu/eslint-config 10.0.0         | dependencies | mixed: dependencies (Vue, pnpm, Vitest), optional peers (React, Svelte, Astro, Solid, Next.js) |
| @sxzz/eslint-config 9.1.0           | dependencies | mixed: dependencies (Vue, pnpm), optional peers (Astro, UnoCSS)                                |
| @vercel/style-guide 6.0.0           | dependencies | dependencies (React), an optional peer (Next.js)                                               |
| eslint-config-airbnb-extended 3.3.0 | dependencies | dependencies                                                                                   |
| eslint-config-next 16.5.3           | dependencies | none                                                                                           |
| eslint-config-xo 9.0.0              | dependencies | none                                                                                           |
| neostandard 0.14.2                  | dependencies | none                                                                                           |

- ESLint's page on [shareable configs](https://eslint.org/docs/latest/extend/shareable-configs) also puts plugins and parsers in `dependencies` and ESLint in `peerDependencies`.
