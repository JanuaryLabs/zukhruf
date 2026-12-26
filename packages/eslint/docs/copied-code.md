# Code that is in two places

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names both files.

## In two places

**The shipped files of a package in the linted file's program.**

- Places: `packageScopes` in `src/errors/one-error-scope.ts` and `packageRepeats` in `src/errors/unique-error-name.ts`.
- Same: each caches by program in a `WeakMap` and then by package root, keeps the source files of the program that are not declarations, not of an external library, not tests, `src/testing` or fixtures, and whose `nearestPackage` is the package, orders them by path, and walks each with `ts.forEachChild`.
- Differs: what the walk collects. `packageScopes` keeps each `new ErrorScope(…)`; `packageRepeats` keeps each `brand`, `brandOperational` or `brandFamily` call whose name an earlier one took, with that earlier one.
- Extraction waits for a third place (backlog item in the zukhruf repo, "a third consumer").

**A config object of a host's flat config (`isConfig`).**

- Places: `isConfig` in `src/overrides/host-config.ts` and in `src/overrides/preset-blocks.ts`.
- Same: each narrows an unknown entry of a loaded config array to `Linter.Config` with `isRecord`.
- Differs: nothing.
- Extraction waits for a third place (backlog item in the zukhruf repo, "a third consumer").

**The output of a Node program (test helper).**

- Places: `outputOfProgram` in `src/modern-node/crypto-hash.test.ts` and in `src/modern-node/timers-promises-set-immediate.test.ts`.
- Same: each runs `code` as an ES module with `node --input-type=module --eval` through `Command#run` of `@zukhruf/process`, asserts exit code 0 with the program's stderr as the message, and gives its stdout.
- Differs: nothing.
- Extraction waits for a third place (backlog item in the zukhruf repo, "a third consumer").

**Which project gets the test target of `@zukhruf/nx/test`.**

- Places: the `createNodes` of `packages/nx/src/test/plugin.ts`, where it gives test files to their roots and where it skips a root (no target for the workspace root, a project that owns a Claude Code mod of `packages/nx/src/mod/mods.ts`, a project with a `vitest.config.*`, or one whose `vite.config.*` has `test`); copied into `ownsMod` and `hasTestTarget` of `src/test-files/test-target.ts` for `tests/no-own-test-timeout`. The test file pattern and the config file names are no copy: both read them from `packages/nx/test.json`, the rule from the `./test.json` export of the `@zukhruf/nx` that `nx.json` names.
- Same: no target for the workspace root, nor for a project that owns a mod (a plugin root at or above the project loads a hooks file with a `modules` array, its `hooks/hooks.json` or a path that the manifest's `hooks` field names, no plugin root nearer to that hooks file loads it too, and the project is the nearest one above that hooks file; a missing or non-JSON file makes no mod), nor for a project with a config file of `test.json`'s `viteConfig` or `vitestConfig`.
- Differs: the copy counts each project with a `vite.config.*` as a Vitest project, because Vite resolves the config asynchronously and a rule runs synchronously. It finds a file's project with `projectOf`, the nearest folder with a `project.json` or a `package.json`; the plugin also asks the package-manager workspaces about a `package.json` folder. The copy reads the plugin roots at and above the project and, for each hooks file, the folders between it and its plugin root to find the nearest loader; the plugin reads every manifest that Nx's glob gives and keeps the nearest loader of each hooks file. `@zukhruf/eslint` cannot import `@zukhruf/nx`, which depends on it.
- Mirror the Vitest and the mod rules in both: a change to the plugin changes the copy in the same commit, and the commit names both files.

**The file names that Vite and Vitest load as their config.**

- Places: `viteConfig` and `vitestConfig` in `packages/nx/test.json` (read by `packages/nx/src/test/plugin.ts` and, through `src/test-files/test-target.ts`, by `tests/no-own-test-timeout`), and `VITE_CONFIG` and `VITEST_CONFIG` in `src/test-files/one-test-runner.ts`.
- Same: each matches `vite.config.*` or `vitest.config.*` with the extensions `js`, `ts`, `mjs`, `mts`, `cjs` and `cts`.
- Differs: nothing. The owner of the list is Vite and Vitest, but neither exports it: Vite 8.3.8 keeps `DEFAULT_CONFIG_FILES` in `dist/node/chunks/node.js`, which no entry of its `exports` map exports, and Vitest 4.1 keeps `configFiles` in `dist/chunks/constants.*.js`, which `vitest/config` and `vitest/node` do not export. `tests/one-test-runner` runs in workspaces without `@zukhruf/nx`, so it cannot read `test.json`.
- Not a third place: `rootVitestConfig` in `packages/nx/src/generators/react-app/root-vitest-config.ts`. It matches the root files that `@nx/vitest` writes or leaves in place, in the extensions that `tsc` reads: also `vitest.workspace` and `vitest.projects`, which Vitest 4 does not load, and no JavaScript file. Its owner is the `configuration` generator of `@nx/vitest`, so it changes when that generator does, not when Vite or Vitest loads one more file name.
- Extraction waits for a third place (backlog #8520, "a third consumer").

**The stat data that says a file is unchanged.**

- Places: `FileStamp` in `packages/fs/src/file-stamp.ts`, the source; copied into `fileStamp` of `src/workspace/parsed-file.ts`.
- Same: the device, the inode, the size, and the write and change times in nanoseconds, from one bigint stat, joined into one string.
- Differs: a missing file has a stamp of its own in the source; the copy lets the error of `statSync` reach the caller. The copy has no path, no `modifiedAt` and no asynchronous read.
- `@zukhruf/fs` is already the shared home, but the copy cannot import it: the root ESLint config runs `packages/eslint/src` before any `dist` exists ([ADR 0003](adr/0003-the-workspace-lints-with-source.md)).
- Mirror the fields in both: a change to the source changes the copy in the same commit, and the commit names both files.

**Which callback is the body of a test case (`isTestCase`).**

- Places: `isTestCase` in `src/test-files/declarations.ts` (used by `tests/no-tabular-test`) and `isTestCase` in `src/test-files/prefer-each.ts`.
- Same: each takes a function expression or an arrow function whose parent is a call, and says whether that call declares a test: `test(…)`, `it(…)`, a modifier such as `test.skip(…)`, or the call that `test.each(rows)` returns.
- Differs: how the call is known. `declarations.ts` goes by name: the root of the callee is named `test` or `it`, whatever declares it. `prefer-each.ts` goes by import: the call is one that `ReferenceTracker` followed from `node:test`, `vitest` or `@zukhruf/parameterized-test`. With `import { test as check } from 'node:test'`, the callback of `check(…)` is a test case for `prefer-each.ts` and not for `declarations.ts`; with `import { test } from './fixture.ts'`, the callback of `test(…)` is one for `declarations.ts` and not for `prefer-each.ts`. With `import { test } from 'node:test'`, the callback of `test.describe(…)` or `test.before(…)` is a test case for `declarations.ts` and not for `prefer-each.ts`. `tests/prefer-each` must know the module, because it tells the reader to use `test.each` of `@zukhruf/parameterized-test`, which cannot declare the tests of another module.
- Extraction waits for a third place (backlog #10549, "a third consumer").

**The names that npm always publishes, and always leaves out.**

- Places: `defaults`, `strictDefaults` and `strict` in `lib/index.js` of npm-packlist 11.3.2, and `LEFT_OUT` and `DECIDED_BY_NPM` in `src/manifest/npm-publishes.ts`.
- Same: the patterns and their order. `LEFT_OUT` is `defaults`; `DECIDED_BY_NPM` is `strictDefaults` and `strict`.
- Differs: the copy writes a pattern with `{,.*[^~$]}` as two patterns, and `/.git`, which npm names twice, once. The owner of the lists is npm, but npm-packlist does not export them: its one entry exports the walk and its `Walker` class, and `strict` is a constant inside a method. The walk itself reads the disk, and the rule must not (ADR 0005).
- `src/manifest/npm-publishes.test.ts` fails when npm drops or changes a name. It does not see a name that npm adds, so compare the lists when npm-packlist gets a new version (backlog #10445).
- Extraction waits for a third place.

**The codes of a missing file (#10281).**

- Places: `isMissingFileError` in `packages/fs/src/errno.ts`, the source; copied into `NO_FILE` of `src/manifest/module-imports.ts` and into `NOTHING_THERE` of `src/workspace/root-files.ts`.
- Same: `ENOENT` and `ENOTDIR` say that no file is at the path ([its ADR 0020](../../fs/docs/adr/0020-one-predicate-says-that-no-file-is-at-a-path.md)).
- Differs: `NO_FILE` also has `EISDIR`, because `readSource` reads a path that can be a folder. Both copies read the code with `isRecord`, the source with `isErrno`.
- Why they stay: `@zukhruf/fs` is only a dev dependency here, and the root ESLint config runs `packages/eslint/src` before any `dist` exists ([ADR 0003](adr/0003-the-workspace-lints-with-source.md)).
- A change to the codes of the source goes into each copy, and the commit names all the files.

**Whether a path is a folder or lies below it (#10282).**

- Places: `containsPath` in `packages/fs/src/contains-path.ts`, the source; copied into `src/workspace/contains-path.ts`, which `src/manifest/built-sources.ts`, `src/manifest/module-imports.ts` and `src/nx-project/no-missing-asset-input.ts` import.
- Same: the body. The names are compared one at a time and the folder itself counts, so a folder named `..cache` is inside ([its ADR 0021](../../fs/docs/adr/0021-a-folder-contains-a-path-by-its-names-one-at-a-time-and-the-folder-counts.md)).
- Differs: nothing.
- Why it stays: as for the codes of a missing file above, and a tiny helper stays a copy when one home would give a package a dependency that it does not have ([root ADR 0001](../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md), rule 4).
- A change to the body of the source goes into the copy, and the commit names both files.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                                      | Source                                                  | What changed                                                                                                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stringValue` in `src/tsconfig/no-cross-project-paths.ts`                 | The same in `src/nx-project/no-missing-asset-input.ts`  | Nothing.                                                                                                                                                     |
| `isTestContext` and `importedName` in `src/test-files/no-serial-tests.ts` | The same in `src/test-files/no-test-lifecycle-hooks.ts` | `isTestContext` reads the type annotation of the parameter and the import it names in other steps; `importedName` is the same.                               |
| `isTimerCall` in `src/test-files/no-sleep-poll-loop.ts`                   | The same in `src/test-files/no-timer-race.ts`           | `isTimerCall` takes no set of names and reads `TIMERS`, and it gives a `boolean` where the source is a type guard.                                           |
| `kitBindings` in `src/react/no-native-control.ts`                         | The same in `src/react/require-command-group.ts`        | `kitBindings` collects the inputs that `KIT_INPUTS` holds from `SHADCN`, where the source collects each `Part` that `isPart` accepts from `@zukhruf/shadcn`. |
| `kitBindings` in `src/react/no-native-control.ts`                         | The same in `src/react/require-select-group.ts`         | `kitBindings` collects the inputs that `KIT_INPUTS` holds from `SHADCN`, where the source collects each `Part` that `isPart` accepts from `@zukhruf/shadcn`. |
