# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. A fix in one copy is made in the other copy too, and the commit names both files.

## The workspace root gets no targets

**`src/test/plugin.ts` (`root !== '.'`) → `src/format/plugin.ts` (`dirname(file) !== '.'`).**
The workspace root is an Nx project when its `package.json` has an `nx` key or it has a `project.json`, or when the lint area makes it one, but the test and format areas give it no targets (ADR 0003). The lint area gives it a `lint` (ADR 0035): it also filters the root (`dirname(file) !== '.'` in `src/lint/plugin.ts`), but only to list the other roots its lint ignores, which is other knowledge. `src/api-report/plugin.ts` (`root !== '.'`) is a third place of the rule (#4019 notes it). The test area leaves out the test files that the root owns. The format area leaves out the root's own config file, so the root gets no `prettier --check .`. A third area that gives targets extracts the rule (backlog #4019).

## The drop of the apply of a store's declaration (migration)

**`src/migrations/update-0-8-642/move-model-cache-to-database.ts` → `src/migrations/update-0-8-649/move-checkpoint-stores-to-database.ts`: `Rewrite.#dropApply`, with the tail of `Rewrite.visit` and `Rewrite.finish` around it.**
Both run on `rewriteTypeScript` of `src/migrations/typescript-rewrite/` (#9154), which holds the walk, the imports, the manifests, the log, the deletion of a statement (`FileRewrite.deleteStatement`), the call a statement makes (`statementCall`) and the count of the `SqliteDatabase`s that wrap one connection (`SqliteDatabaseWraps`). What stays copied is the rule of a store whose declaration a host applied: a statement `<declaration>.apply(…)` or `.check(…)` goes, and the log says that the store provisions its own tables at its first operation. Each copy reads its own declarations (`#declaration`). A third migration that drops the apply or the check of a declaration extracts the rule; a store that a host installed with a static method of its own, as `PostgresStore.install` of `@zukhruf/mutex`, is another form.

## Whether the arguments of a call run code of the host (migration)

**`src/migrations/update-0-8-670/move-mutex-database-stores-to-database.ts` → `src/migrations/update-0-8-673/move-sqlite-queue-and-notify-to-database.ts`: `effectFree`, `isStableRead`, `outer` and `Rewrite.#memberText`.**
Both drop a statement that calls the static `install` of a store only when its arguments run no code of the host (a name, a chain of property reads, a literal, a new of one, or an object literal of those), so a deleted install never takes a call of the host with it. They find the node around a call through its parentheses with `outer`, and keep the comments before a kept option with `#memberText`. The code is the same, except that the second `#memberText` takes any member of an object literal, since the queue keeps a spread of its settings in place (queue ADR 0015). The second copy also checks the arguments of the `using X = open(…)` of a block it drops. Its `unwrap` takes an expression where the first one's takes any node, so it is no copy. Mirror every fix in both copies and name both files in the commit; a third migration that drops a call by what its arguments run extracts them into `src/migrations/typescript-rewrite/syntax.ts`.

## The deletion of a YAML key with the comment that explains it (migration)

**`src/migrations/update-0-8-738/name-ci-workflow-check-and-test.ts` (`withoutKey`, `paragraphsAbove`, `joined`, `mentions`) → `src/migrations/update-0-8-760/delete-tested-tags-from-affected-range.ts` (`withoutInput`, `withoutParagraphs`, `withoutDoubleBlank`).**
Both cut one key out of the text of a workflow, and its parent key when no other key is left. The rule of the blank lines is the same: when the parent goes, a blank line above it goes too if a blank line or the end of the file is below. The rule of the comments is the same: a bare `#` separates paragraphs, the last paragraph directly above the key goes, a paragraph above the parent goes when it names the key, and a paragraph that names another key stays. What differs: the first copy deletes an `env` variable, counts only the variables below it as other keys when it reads the paragraph above the key, works on lines and skips a map in braces. The second deletes the input `tested-tags` of affected-range (#10192), counts the action's own inputs `workflow-id` and `last-successful-event` as other keys, also when they are commented out, and works on the positions that yaml gives. So it also cuts a pair in braces (`withoutFlowPair`, `withoutPairAboveComma`), where the rule of the comments does not apply, an empty block scalar, a parent behind the dash of its step and a file with Windows line ends, and a `#` line inside the value above is no comment to it. Mirror each fix of the shared rule in both files and name both in the commit; a third migration that deletes a YAML key with its comment extracts the rule.

## Where the text of a YAML pair ends, and which invalid workflow gets a step (migration)

**`src/migrations/update-0-8-760/delete-tested-tags-from-affected-range.ts` (`pairEnd`; the check of the action's name before the step for an invalid file) → `src/migrations/update-0-8-263/add-nx-remote-cache.ts` (`end` in `addKeys`; the check of `setupWorkspace` before the parse).**
Both take the end of the range that yaml gives the value of a pair, or its key when it has no value, and leave out the white space before it, because the range of a map or a block scalar also holds the line breaks below it. Both give the next step for a workflow that is not valid YAML only when its text names the action they edit, so a repository that never used the action hears nothing. What differs: the first cuts from that end, trims only inside the range of the value, and tests the action's name after the parse failed. The second inserts lines below the line of that end, trims the text up to it, and tests the name before the parse. Mirror every fix in both files and name both in the commit; a third migration that needs either one extracts it (backlog #10755).

## Whether a workflow still means the same after an edit of its text (migration)

**`src/migrations/update-0-8-263/add-nx-remote-cache.ts` (`means`) → `src/migrations/update-0-8-738/name-ci-workflow-check-and-test.ts` (`otherValues`, with the comparison in `dropRedundantEnv`).**
Both read the new text of a workflow before they write it, and write it only when it is valid YAML and has the values that the edit means; else the text stays and a next step says what to do by hand. Both take a `ReferenceError` of `toJS` as a text that is not valid, because an alias with no anchor is no parse error in yaml. Both raise yaml's limit on aliases from 100 to 10,000, because the file is the repo's own, and keep a limit, because anchors that nest double the work at each level; a file above it also throws a `ReferenceError`, so it stays with the step. What differs: the first compares the new text with a document that holds the edits, as values. The second compares the text before and after a cut, both without the variables that setup-workspace sets itself. It writes each alias out as JSON, so that each job that reads an env counts on its own, and so it also refuses an alias inside its own anchor (a `TypeError` of `JSON.stringify`). Mirror every fix in both files and name both in the commit; a third migration that proves an edit by its result extracts it (backlog #10802).

## The targets of a `Build` in the pre-push hook (migration)

**`src/migrations/update-0-8-561/add-api-report-checks.ts` (`buildEdit`) → `src/migrations/update-0-8-798/prove-lint-and-typecheck-before-push.ts` (`readBuild`, `builds`).**
Both read the `targets` of a `new Build(…)` of @zukhruf/git-hooks in `.husky/pre-push.ts`, take `['build']` for a `Build` that names none, write the missing targets into the array, and give a next step for targets that are no array literal. What differs: the first edits the first `Build` of the hook and puts `'api-report'` last. The second reads every `Build`, because agent-plugin runs `bundle:check` in a `Build` of its own before the one that builds, edits the one that runs `build`, puts its targets first, and also leaves an array with an element that is no string. Mirror every fix in both files and name both in the commit; a third migration that adds a target to a `Build` extracts the reading, from the second copy.

## A pin below a release rises to it, in its own style (migration)

**`src/migrations/update-0-8-828/move-test-collection-to-capricious.ts` → `src/migrations/update-0-8-831/rename-query-format-to-row-format.ts`: `raisePins`, `raiseManifestPins` and `startsAtRelease`.**
Both raise each `@capricious/*` pin of `dependencies` and `devDependencies` that admits a version below a release of capricious to that release, never down, in each package.json that Git does not ignore, outside `dist`. An exact, `^` or `~` pin keeps its style (`parsePin`), any other range stays with a next step, a peer or optional range stays and gets a next step only when it does not admit the release, and a package that the workspace holds itself stays. What differs: the release (0.1.104, 0.1.105) and the name in the next steps. The source reads its constants and also takes `startsAtRelease` to choose the range of a package that it adds (`fitsCollections`), so its functions stay private there. `raiseDeclaredPins` of `src/migrations/workspace.ts` is another rule: it writes the pin of a generator over any range that the host has. Mirror every fix in both files and name both in the commit; a third migration that raises pins to a release extracts the three functions (backlog #11586).

## The next step for each renamed fact of `ExportRename` (migration)

**`src/migrations/update-0-8-666/rename-mssql-classes.ts` (`renameSteps`) → `src/migrations/update-0-8-831/rename-query-format-to-row-format.ts` (`renameSteps`, `renamedUses`).**
Both turn each name that `ExportRename` changed into a next step, by its form: one for each specifier, with the number of uses that it renamed, and one for each read and each augmentation. What differs: the source gives a line and the copy a position, and the two word a kept import and a re-export in other words. The step for a place that the rename cannot follow is no copy: `StaySteps` of `src/migrations/typescript-rewrite/stay-steps.ts` gives it to both, and to `src/migrations/update-0-8-673/move-sqlite-queue-and-notify-to-database.ts`. That migration is no third place of the renamed facts: it logs one sentence for every form, at each use. Mirror every fix in both files and name both in the commit; a third migration that logs each fact by its form extracts it (backlog #11591).

## The entry of a migration over the backends (migration)

**`src/migrations/update-0-8-817/start-backends-with-opentelemetry.ts` → `src/migrations/update-0-8-842/send-backend-logs-over-otlp.ts`: the default export.**
Both only give their name and their own `moveBackend` to `migrateBackends` of `src/migrations/workspace.ts`, which holds the walk, the name before each next step and the formatting, also for `src/migrations/update-0-8-843/serve-backends-in-compose.ts`. Nothing is left to extract, because Nx needs one exported function for each migration.

## The new name of a package that moved to another repo (migration)

**`src/migrations/move-parameterized-test-to-testrig/move-parameterized-test-to-testrig.ts` → `src/migrations/move-chaos-to-testrig/move-chaos-to-testrig.ts`: `moveParameterizedTestToTestrig` as `moveChaosToTestrig` (the walk over the source files and the next step for the documents), and `movePin`.**
Both give a package whose exports stay the same its new npm name (#9618): as text in each source file, as a key in each manifest, whose pin keeps its style, and as one next step for the Markdown, JSON and YAML files. The code is the same, except for the two names and the version. The first copy also gives the pre-push hook the scope `@testrig`, which the second needs no more. A third package that moves whole to a new name extracts the rename (#12022). `@zukhruf/testing` is split by area when it moves, so an import of it does not only change its name.

## The manifest of an app project

**`src/generators/react-app/generator.ts` (`writeProjectPackageJson`) → `src/generators/node-app/project/package-json.ts` (`writeProjectPackageJson`).**
Both update the `package.json` that the Nx generator of the app wrote: `type: module`, no scripts, the dependencies of the kind of app, and the targets in its `nx` key. The dependencies and the targets are each generator's own, and `node-app` also deletes three targets of `@nx/node`. The two are 0.90 alike since the `serve` of a backend is one Compose command (#11645, step 2).

## The host port of the `database` service

**`src/migrations/update-0-8-40/add-local-postgres.ts` (`localDatabase`) → `src/generators/prisma/generator.ts` (`serverPort`, `withValues`, `shortSyntax`).**
Both read the port of this machine that the service `database` publishes for 5432, so that a db package connects to the server that is there: the migration from the root `compose.dev.yml` that prisma wrote up to 0.8.842, and the generator from `compose.yml`. What differs: the migration reads the text with regular expressions, takes only `127.0.0.1:<port>:5432`, reads `POSTGRES_DB` and checks the login too, and gives a next step for any other file. The generator reads the file with the `yaml` package, fills in the variables from the root env files, takes the short and the long form of a `ports` entry that answers on 127.0.0.1 (no host address, `0.0.0.0` or `127.0.0.1`), and stops a run for a new db package with an error for any other file (#5541). `readDevDatabase` of `src/migrations/update-0-8-843/move-local-postgres-to-compose.ts` is no third place: it takes the port of `compose.dev.yml` only while the service `database` there is exactly what prisma wrote, so it decides nothing about the forms that a port can have. Mirror every fix in both copies and name both files in the commit; a third place that reads the port of a file that a person can change extracts it (backlog #10595).

## Copies shared with other packages

**The move of a pin to a new version, in its own style.** `parsePin` of `src/migrations/pin.ts` is the source. Three migrations of this package call it, `src/migrations/update-0-8-117/move-zukhruf-pins-in-project-manifests.ts`, `src/migrations/update-0-8-828/move-test-collection-to-capricious.ts` (#11270) and `src/migrations/update-0-8-831/rename-query-format-to-row-format.ts` (#11571). `packages/git-hooks/src/newest-release.ts` (`PIN` and `pinsOf`; its ledger, `packages/git-hooks/docs/copied-from-nx.md`, has the entry) is the one copy left: an exact, `^` or `~` pin moves to the new version in its own style, and another spec and a peer range stay. It stays a copy by [root ADR 0001](../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md) rule 4: this package would give each user of the hooks its dependencies and four peers for three lines (#7026). The two differ today: `parsePin` reads the version with `semver.valid`, and the regular expression of git-hooks misses a prerelease with a hyphen (`0.1.86-rc-1`), a `v` prefix, build metadata and white space, and takes `01.2.3`, `1.2.3-01`, `1.2.3-a_b` and a number above the safe integers, which semver refuses. Backlog item #11463 makes git-hooks read versions with `semver` too. A fix in one copy goes into the other.

**The PATH of a hermetic test environment (test helper).** `toolFolders` and the `PATH` of `workspace` in `src/testing/workspace.ts` are copied in `packages/git-hooks/src/testing/hooked-repository.ts` (its ledger has the entry): the folder of each named program, found with `command -v`, after node's and before /usr/bin and /bin. Until a third place needs it, a fix in one copy goes into the other.

**The replacement of a function that the whole process shares, for one test (test helper).** `captureLogs` in `src/testing/logger.ts` replaces the methods of the logger of `@nx/devkit` as `src/testing/interpose.ts` of `@zukhruf/fs` replaces functions of `node:fs/promises`. [The ledger of fs](../../fs/docs/copied-code.md#copied-the-same-replacement-on-other-targets-8550) says why such a replacement stays a copy, and lists places that have one, but not all of them (#8550).

## Test helpers of one name that build other workspaces

copy-check's near-copy check finds these pairs alike (#6122). Each builds the workspace that its test needs, so each stays in its test file:

- `workspace` of `src/test/plugin.test.ts` and of `src/format/plugin.test.ts`: the plugin's own target type and the packages it links (`vite` or `prettier`).
- `workspace` of `src/migrations/update-0-8-70/move-peers-in-project-manifests.test.ts` and of `src/migrations/update-0-8-116/type-check-config-files.test.ts`: the generators that make the projects each migration reads (a React app, or a Prisma package).
- `workspace` of `src/migrations/update-0-8-69/add-sdk-build-edges.test.ts` and of `src/migrations/update-0-8-70/move-peers-in-project-manifests.test.ts`: the generators each migration reads (the client, or a React app).
- `workspace` of `src/migrations/update-0-8-69/add-sdk-build-edges.test.ts` and of `src/migrations/update-0-8-116/type-check-config-files.test.ts`: the generators each migration reads (the older ports, or a Prisma package).
- `workspace` of `src/migrations/update-0-8-60/add-generated-source-defaults.test.ts` and of `src/migrations/update-0-8-40/node-env-production.test.ts`: the generators each migration reads (one more Dokploy generator).
- `today` of `src/migrations/update-0-8-846/run-production-from-compose.test.ts` and of `src/migrations/update-0-8-847/test-backends-in-stack.test.ts`: the generators and the older state that each migration reads (the images of 0.8.850, or the optional endpoint of 0.8.860). Both take the ports of 0.8.850 from `restoreDefaultPorts`.
- `today` of `src/migrations/remove-error-text-from-spans/remove-error-text-from-spans.test.ts` and of `src/migrations/send-log-records-and-one-otlp-format/send-log-records-and-one-otlp-format.test.ts`: the same three lines, the workspace of one backend as node-app writes it now. A third test that needs exactly this moves it to `src/testing/generator-tree.ts`, beside `initializedTree`.
- `workspace` of `src/api-report/plugin.test.ts` and of `src/dataset/plugin.test.ts`: the plugin's own target type and the lockfile entries it needs (`@microsoft/api-extractor`, or none).

**`packageJson`, the text of a package.json with a name and version 0.0.0 (test helper).**

- Places: `src/lint/plugin.test.ts` and `src/format/plugin.test.ts`.
- Same: the code.

## The tofu check of generated infra against the dokploy-stack module of the checkout (test)

**`src/generators/dokploy/generator.test.ts` 'the generated infra validates against the dokploy-stack module of the checkout' → `src/generators/auth/generator.test.ts` 'the infra with the auth lines is formatted and validates against the dokploy-stack module of the checkout'.**
Both copy the generated `infra/` and `compose.yml` to a temp root beside the checkout's `dokploy-stack` module, point the module call at it, and run `tofu init -backend=false -input=false -lockfile=readonly` and `tofu validate` with OpenTofu's plugin cache `join(tmpdir(), 'zukhruf-nx-tofu-plugins')`, so the providers download once per machine (#6062, #7877). The auth copy checks one generator combination and runs `tofu fmt -check` first. A third test that needs it extracts a test helper (#4753).

## The runtime stage of the image of a node-app

**`src/generators/node-app/server-build/esbuild/dockerfile.ts` → `src/generators/node-app/server-build/none/dockerfile.ts`.**
Both write `BUILD_SHA`, the `ENV` line with `UI_ROOT` and `EXPOSE`. What differs: the image of the stage (`RUNTIME` in `none`), what is copied from the build, the user, and the command. The stages before it are one text, `server-build/build-stages.ts`, which also holds the health check (`healthcheckLines`; `esbuild` has it in the stage `base`) and the lines that set `NODE_NO_WARNINGS` and `OTEL_LOG_LEVEL` (`jsonOnlyLines`), as the migrations `start-backends-with-opentelemetry` and `send-backend-logs-over-otlp` write them too. Mirror a fix in both, and name both files in the commit. A third server build takes these lines out (ADR 0039, #10194).

## The leaves of a JSON value, without the commands (test helper)

**`src/e2e/upgrade.ts` (`leaves`, `commandKeys`) → `src/testing/baseline.ts` (`leaves`, `commandKeys`).**
Both list each leaf of a JSON value at its path (`plugins[8]`, `targets.serve.cache`) and leave out `command` and `commands`, because a repo owns a command after the generator wrote it (ADR 0017 decision 4). The upgrade check compares two installed workspaces with it, and `differences` two virtual trees. `src/e2e/upgrade.ts` runs the whole check when it is imported, so no other file can import it. What differs: the copy takes the keys to leave out as a parameter, since it also reads JSON files that hold no targets, and it gives an object or a list with nothing left to compare a leaf of its own (`{}`, `[]`), so a target that holds only a command and is missing on one side is a difference; the source gives it none. Mirror every fix in both copies and name both files in the commit; a third place that lists the leaves extracts them (backlog #10379).

## The source of a migration that migrations.json names (test)

**`src/migrations/migrations.test.ts` (the test 'each migration points at a module that exports a generator') → `src/testing/baseline.ts` (`migrated`, `exportsGenerator`).**
Both turn the `implementation` of an entry (`./dist/….js`) into its source (`./src/….ts`), import it, and check that its default export is a function. What differs: the test collects each broken entry, and `migrated` throws at the first one and runs the function. Mirror every fix in both copies and name both files in the commit; a third place that loads a migration by its entry extracts it (backlog #10380).

## The services of a compose.yml that can be no YAML (migrations)

**`src/migrations/update-0-8-844/complete-database-in-compose.ts` (`readServices`) → `src/migrations/update-0-8-846/run-production-from-compose.ts` (`readServices`).**
Both give the services of `compose.yml`, or `undefined` for a file that is no YAML, which a migration of 0.8.843 has named already. What differs: nothing. The source is a released migration, which stays as it is, so the third migration that needs it moves it to `src/migrations/workspace.ts`.

## The CONNECTION_STRING of an `environment` (migration)

**`src/migrations/update-0-8-844/complete-database-in-compose.ts` (`environmentUrl`) → `src/generators/dokploy/compose.ts` (`hasOwnUrl`).**
Both read `CONNECTION_STRING` from an `environment`, which Compose takes as a map or as a list. What differs: the first gives the value, and the second only whether there is one. The source is a released migration, which stays as it is. A third reader extracts the rule into `src/generators/compose.ts`.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                                                                                                       | Source                                                                      | What changed                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultImportOf`, `isExtendsArray`, `isText`, `tailwindOf` and `reactOf` in `src/migrations/update-0-8-381/use-eslint-tailwind-export.ts` | The same in `src/migrations/update-0-8-66/rename-eslint-react-config.ts`    | `defaultImportOf` gives the name and its import declaration, where the source gives the name text; `isExtendsArray` and `isText` are the same. |
| `keyOf` in `src/migrations/update-0-8-395/move-vite-hmr-options-to-ws.ts`                                                                  | The same in `src/migrations/update-0-8-386/remove-vite-commonjs-options.ts` | `keyOf` takes any member of an object literal and gives `undefined` for a spread, where the source takes a property assignment.                |
| `rootTsconfig` in `src/generators/library/files.ts`                                                                                        | The same in `src/generators/ui-package/files.ts`                            | Nothing.                                                                                                                                       |

## The delete of one item of a list

**`src/migrations/update-0-8-587/remove-root-lint-hook-steps.ts` (`deletion`) → `src/migrations/remove-fix-test/remove-fix-test.ts` (`deleteItem`).**
Both delete an item of a comma-separated list with its comma. `deletion` also deletes the comments around the item. `deleteItem` keeps them, because a comment on the line before belongs to the previous item. A third migration that needs it moves it to `src/migrations/typescript-rewrite/syntax.ts` (#11980).

## The settings that name a variable (migration)

**`src/migrations/remove-error-text-from-spans/remove-error-text-from-spans.ts` → `src/migrations/send-log-records-and-one-otlp-format/send-log-records-and-one-otlp-format.ts`: `settingsWithNoEffect`.**
Both look for variables that no longer have an effect in the env files, the `Dockerfile` and `compose.yml` of a backend, with the comments taken out, and name them in one next step. The copy looks for a name anywhere in each file, where the source wants the start of an entry in an env file, and it has other variables and another text. A third migration that looks for such settings extracts the search.
