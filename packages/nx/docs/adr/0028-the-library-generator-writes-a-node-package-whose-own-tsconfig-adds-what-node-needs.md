# The library generator writes a Node package whose own tsconfig adds what Node needs

Status: Accepted 2026-12-04 by the owner (backlog #7184; #7094 closed by it).

## Context

The generators wrote apps (`node-app`, `react-app`), a UI package (`ui-package`) and a db package (`prisma`), but no Node library. On 2026-12-04, 83 library packages in zukhruf (40), elt (13), deepagents (12) and sdk-it (18) had each been made by copying a sibling by hand. neveragain, a repo of libraries only that the preset started on 2026-12-03, had no sibling to copy, and its rule is to fix a gap of the root files in this package, never by hand.

`init` writes the base for bundled apps: `module: ESNext`, `moduleResolution: Bundler`, `emitDeclarationOnly`, `importHelpers`. A library is run by Node from its `dist`, so tsc must emit its JavaScript, resolve as Node does, and rewrite each `.ts` import to `.js`. zukhruf and elt put that in their base (`module: NodeNext`, `rewriteRelativeImportExtensions`, `types: ["node"]`). #7094 proposed an `init` option for such a base.

`@nx/js` 24 solves the same need in each project: its `init` takes a `platform` (`node` gives a `nodenext` base, else `bundler`), and its `library` generator writes `moduleResolution: nodenext` into the library's own `tsconfig.lib.json`, with only the options that differ from the root base (`@nx/js` `library.js` `getCompilerOptions`, `getNeededCompilerOptionOverrides`).

## Decision

- `@zukhruf/nx:library` writes a Node library in the shape of zukhruf's newest packages (`@zukhruf/chaos`): `package.json` with `type: module`, an export map whose first condition is the workspace's source condition (`@<scope>/source`, the root package name), `files`, the root `license`, and `publishConfig.access: public` or `"private": true` from the required `visibility`; `project.json` with `projectType: library` and the given tags; `tsconfig.json`, `tsconfig.lib.json` (`src` → `dist`), `tsconfig.spec.json`; `src/index.ts` when missing; the reference in the root `tsconfig.json`.
- The library's own tsconfigs add `module` and `moduleResolution` `NodeNext`, `emitDeclarationOnly: false`, `rewriteRelativeImportExtensions: true`, `importHelpers: false` and `types: ["node"]`, each only when the base does not already have it. On zukhruf's or elt's base they add nothing. The base of `init` stays as it is, so one repo can hold bundled apps and Node libraries.
- It runs `init` first, and a second run keeps the package as it is. It keeps a `README.md` and a `src/index.ts` that are already in the folder, so a package whose API was put on paper first (lib-creator step 3) keeps its paper.
- The package name must be in the workspace scope, and `visibility` and `description` have no default.

## Considered options

- **An `init` option for a NodeNext base (#7094).** Rejected: the whole repo would pick bundled or Node once, and a repo with both would need a second base. `@nx/js` keeps the choice in each library.
- **Call `@nx/js:library` and reshape its output, as `ui-package` does with `@nx/react`.** Rejected: its output differs from zukhruf's shape in most files (a `README.md`, a sample function and test, its own tsconfig keys, `useProjectJson`), so the generator would delete more than it keeps.
- **`importHelpers` left as the base has it.** Rejected: with JavaScript emitted, a helper import needs `tslib` in the package's dependencies, which the generator does not add.

## Status 2026-12-04, after the first consumer

The first run in a real repo (neveragain, `@neveragain/signals` on 0.8.338) found two gaps that the tests on a virtual tree did not: the library tsconfig named `types: ["node"]` with no `@types/node` installed (TS2688), and a public package had no `repository`, which `@zukhruf/eslint` `manifest/provenance-repository` refuses because npm provenance needs it. The generator now adds `@types/node` to the root `devDependencies` when it adds `types: ["node"]` (the version of `node-app`; a version that is there stays), and gives a public package `repository` with its `directory` from the root `repository`; a public package in a workspace with no root `repository` stops the generator with what to add.

## Status 2026-12-14, a library lints with Modern Node

A host of libraries only (tokenshare) linted no library source with Modern Node: the root `eslint.config.mjs` of `init` applies `modernNodeRecommended` to config files only, so that a browser bundle stays out, and each Node project spreads it in its own `eslint.config.mjs`, as `node-app` and `prisma` write it. The library generator wrote none. `npx eslint --print-config packages/cli/src/api.ts` there showed no `modern-node/` and no `unicorn/` rule, and turning them on found 18 issues. The generator now writes `eslint.config.mjs` with the root config and `modernNodeRecommended` when the folder has none, and the `add-library-eslint-config` migration (0.8.531) writes the same file into each library made before (ADR 0017).
