# Code that is in two places

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names both files.

## In two places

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

**The test target of `@zukhruf/nx/test` and its limit.**

- Places: `packages/nx/src/test/plugin.ts:149` (the default `timeout = 300_000`), `:23-24` and `:185-194` (no target for the workspace root, a project with a `vitest.config.*`, or one whose `vite.config.*` has `test`), and `packages/nx/src/test/test-file.ts:3` (the files a target runs); copied into `src/test-files/test-target.ts` (`DEFAULT_TIMEOUT`, `NODE_TEST_FILE`, `VITE_CONFIG`, `hasTestTarget`) for `zukhruf/no-short-test-timeout`.
- Same: the default limit 300000, the test file pattern, the config file names, and no target for the workspace root.
- Differs: the copy counts each project with a `vite.config.*` as a Vitest project, because Vite resolves the config asynchronously and a rule runs synchronously. It finds a file's project with `projectOf`, the nearest folder with a `project.json` or a `package.json`; the plugin also asks the package-manager workspaces about a `package.json` folder. `@zukhruf/eslint` cannot import `@zukhruf/nx`, which depends on it.
- Mirror the default, the file pattern and the Vitest rule in both: a change to the plugin changes the copy in the same commit, and the commit names both files.
