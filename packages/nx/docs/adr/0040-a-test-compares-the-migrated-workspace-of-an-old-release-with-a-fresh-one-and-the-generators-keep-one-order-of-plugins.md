# A test compares the migrated workspace of an old release with a fresh one, and the generators keep one order of plugins

Tests changed on 2026-12-30 (#11966): the `nx-json.test.ts` of `dokploy` is deleted. `src/testing/baseline.test.ts`, which holds the rules of the comparison, stays whole, because most deletions rely on that comparison. Many tests of single migrations that compared the whole text with a fresh workspace are deleted too, because `baselines.test.ts` makes that comparison.

Amended on 2026-12-29 (#5280, [ADR 0047](./0047-the-sdk-it-generator-writes-the-client-of-a-backend-and-node-app-writes-none.md)): the comments of `app.ts` and the ignore lines of `init` that name sdk-it are accepted rows, because no migration takes them from a repo. The fresh side of an app gets its client from `pair`.

Amended on 2026-12-27 (#11629) for decision 3: `compose.yml` is compared by its values, and by how often it has each comment, and `COMPOSE_PROFILES` of an env file as a set. The services stand in the order in which the generators and the migrations ran, and that order means nothing to Compose. So a comment that moves to another service passes; the test of each migration compares the whole text.

Amended on 2026-12-28 (#9986) for decision 1: a migration that is newer than release 0.8.854 has no version in the source, because the release writes it ([ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md)). `migrated` runs the numbered migrations above the baseline's release in version order, and then each migration with no version in the order of the file. A baseline is of release 0.8.854 or older: a newer one would run again the migrations that it already has, and a test of `src/testing/baseline.test.ts` refuses it. So "a new generator needs a new baseline" waits until a baseline can name the migrations it has.

Status: Accepted 2026-12-25 (backlog #10171).

Decision-makers: Ezz, who chose one order of the plugins (2026-12-25: "every order of adding apps gives the same plugins list"); the session of #10171, on the comparison, its limits, the accepted rows and the rule that places a plugin.

[ADR 0017](./0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md) decision 6 asks that a migration writes what the generator writes now, and that a test compares the two. Nothing enforced it. No test started from the whole workspace of an old release: the "before" was usually today's output with some parts rolled back, so a part that nobody rolled back was equal on both sides. The test of the 0.8.639 migration compared in this way, and did not see that the migration wrote the new `logging.ts` without the `NODE_NO_WARNINGS=1` that goes with it.

The place of a plugin in `nx.json` was one such difference (#10170). Five places in the code each had a rule of their own for it, and the generators of Nx append.

## Decision

1. **A workspace that an old release generated, and that every later migration then ran over, is compared with a fresh one.** `src/migrations/baselines/<shape>-<release>.json` holds what the generators of that release wrote, path to content. `src/migrations/baselines.test.ts` has the recipe that makes one. `migrated` of `src/testing/baseline.ts` runs each migration above that release in version order, `fresh` runs the generators of today, and `differences` compares the two, source files and the Dockerfile included. All of it runs in a virtual `Tree`, with no install and no network.
2. **Each difference gets a migration or an accepted row with its reason.** A row states the file, the place and the value of both sides. The test fails on a difference with no row, on a row whose values changed, and on a row that is no difference any more. A row with no recorded reason names #10381, which decides each of them.
3. **What is compared.** JSON is compared by its values, and a list keeps its order. An ignore or env file is compared by how often it has each line that is not blank. Any other file is compared by its lines after Prettier, without the blank lines outside Markdown, so an unrelated blank line makes no row out of date. A line that crosses only blank lines, or only lines that an accepted row names as one-sided, is not seen as moved. For example, in the Dockerfile of 0.8.142, the comment `# Build from the workspace root` passes when it moves below `FROM node:lts-alpine AS build`. Of each file that is not JSON, the final newline is compared too, as it was before Prettier, which adds one, because a tool that appends a line to a file without it joins the two.
4. **The generators give `nx.json` one order of plugins.** `pluginOrder` of `src/generators/init/nx-json.ts` lists the plugins, and `placePlugin` puts a new one right after the last plugin that is listed before it, or first when there is none. An entry that is there stays where it is. A plugin that `init` registers takes its place from the other plugins of `init` only; any other plugin takes it from every plugin listed before it. The plugins of `init` are the base order, and in an existing workspace a plugin of another generator can stand anywhere among them.
5. **`init`, `node-app`, `react-app`, `prisma` and `dokploy` use it.** `react-app` lets the generators of Nx append `@nx/vite/plugin` and `@nx/vitest`, then takes out the new entries and places them.
6. **A released migration keeps its output.** The migrations 0.8.561 and 0.8.676 call `placePlugin`, which gives their old output. The 0.8.730 migration keeps its own rule, `@nx/js/node` right after `@nx/js/tsx`, or last without it.

## What the comparison does not see

- **The mode of a file.** A migration that writes a hook of `.husky/` again without mode 755 passes, though git skips a hook that is not executable.
- **The order of the lines of an ignore or env file, and of the keys of a JSON object.** `!.env.example` that moves from after `.env*` to before it passes, and so do two values of one env key that change places. One key order is compared: the conditions in the `exports` of a package.json, because Node takes the first that matches.
- **The position of an accepted line.** The row of a line that one side lacks has only its count. The row of a line that both sides have in different places has only the number of shared lines between them. So a line that a row names can move to a wrong place. In the Dockerfile of 0.8.142, a migration that puts `RUN npm ci --omit=dev --ignore-scripts` above the `COPY` of its manifest passes, and the image cannot build. In a file with no accepted rows, such a move is a new difference.
- **Layout and the order of imports.** Both sides are formatted with Prettier, each with the `.prettierrc` of its own workspace, without prettier-plugin-tailwindcss, which this repo does not install, and without `overrides`. So a migration that forgets `formatFiles` passes, unless it also leaves out a final newline, though `nx migrate --run-migrations` formats nothing itself. Prettier also sorts the imports, and their order is the order in which modules load: a migration that moves the import of `./startup.ts` in `server.ts` below the one of `./app.ts` passes. A blank line outside Markdown is left out, so one that a migration adds inside a string of several lines passes too. The test of each migration must see all three.
- **What a repo or a run decides.** Left out are the commands of targets (ADR 0017 decision 4), the version ranges in a package.json, the generated auth secret and the copyright year of a LICENSE. The `packageJsonUpdates` do not run, as they move only versions. For example, the client stub `.sdk-it/package.json` of an old app keeps zod `^4.3.0` where a fresh one has `^4.6.7`, and the comparison stays green. The migration of #7763 needs its own test for that.
- **What no baseline has.** Ten of the 58 migrations, 0.8.117 and older, run on none. `preset`, `dataset` and `--bundler=none` are in no baseline.

## Measured on 2026-12-25

The baselines, on Nx 24.1.1:

| Baseline        | Files | Migrations that run | Accepted rows |
| --------------- | ----- | ------------------- | ------------- |
| app 0.8.142     | 108   | 48                  | 185           |
| app 0.8.674     | 109   | 15                  | 50            |
| app 0.8.762     | 111   | 1                   | 0             |
| library 0.8.565 | 32    | 30                  | 8             |
| library 0.8.757 | 32    | 5                   | 0             |

The rule of decision 4 against the rules that lost, over 13,721 lists of plugins. Each number is how many lists get another result than before #10171:

| Rule                                                               | `init` | 0.8.561 | 0.8.676 | `dokploy` |
| ------------------------------------------------------------------ | ------ | ------- | ------- | --------- |
| A plugin of `init` looks at the plugins of `init` only (chosen)    | 0      | 0       | 0       | 1,179     |
| Each plugin looks at every plugin listed before it                 | 2,380  | 391     | 2,283   | 1,179     |
| As the row above, but a plugin that stands out of order is skipped | 12,973 | 1,752   | 12,657  | 1,465     |

The lists are permutations, so the numbers do not say how common a list is.

All 60 orders of `init`, `node-app`, `react-app`, `prisma` and `dokploy` that the generators accept gave one list. They gave six before.

## Considered Options

- **Only a test of each migration, on a small tree made by hand.** REJECTED. It is how the specs of Nx do it, and how the 0.8.639 defect stayed hidden. Those tests stay, because the comparison has the limits above.
- **Only the nightly comparison of [ADR 0020](./0020-two-nightly-checks-run-the-generated-workspace-and-compare-an-upgraded-one-with-a-fresh-one.md).** REJECTED. It reads npm, so it sees a defect after its release, and it compares no source file and no Dockerfile.
- **A folder of files for each baseline.** REJECTED. The plugins of Nx, ESLint and tsc could take its project files for a project of this repo.
- **Line numbers in the accepted rows.** REJECTED. One new line at the top of `packages/db/src/testing.ts` made 27 of its 38 rows out of date.
- **No formatting before the comparison.** REJECTED. It needed 40 more rows for app 0.8.142, all of them layout.
- **The helpers of Nx, `addPlugin` and `addPluginV1`.** REJECTED. They need a project graph and always append.
- **A plugin that stands out of order is no anchor.** REJECTED (the third row of the table). In 1,305 lists it also makes `init` put `@zukhruf/nx/lint` before `@nx/eslint/plugin`, where it stops with an error.
- **One rule for every plugin, with no exception for the plugins of `init`.** REJECTED (the second row). Where an old `dokploy` left `@zukhruf/nx/opentofu` last, behind the web plugins, `init` would put `@zukhruf/nx/test` behind them too.
- **`placePlugin` in the 0.8.730 migration.** REJECTED. Meddit has `@zukhruf/nx/api-report` last, where the released 0.8.561 migration put it, so `@nx/js/node` would go behind the web and db plugins, which #10170 had fixed.
- **`@nx/js/tsx` in the order.** REJECTED. It is a leftover that the 0.8.730 migration removes.
- **A migration that puts existing workspaces into the one order.** Not decided: it waits for Ezz's answer on #10431. It would change what their owners see. Decided on 2026-12-26: Ezz answered "Write the migration". It is not written yet (#10431).

## Consequences

- A change of what the generators write now needs a migration or a row in the same commit. A new generator needs a new baseline.
- **Nineteen rows of app 0.8.142 stand for a known break, not for an accepted difference, and say so** (#7763). The 0.8.682 migration moves `@sdk-it` to 0.53.43, while `sdk-it.config.ts` keeps the form of 0.46. They go when #7763 ships its migration.
- **An existing workspace can keep another order than a fresh one. This difference is accepted for now, until #10431 is answered.** Since 2026-12-26 the answer is "Write the migration", so the difference stays until that migration ships (#10431).
  - A workspace made with `init`, `prisma`, `react-app` and `node-app` ends the 0.8.730 migration with prisma, vite, vitest, node after the plugins of `init`. A fresh one has node, vite, vitest, prisma. Of the six orders of these three app generators, only `node-app`, then `react-app`, then `prisma` gives the same list on both sides. Before #10171 all six did, because both sides appended.
  - Meddit's list, run through the 0.8.676 and 0.8.730 migrations, ends with test, node, vite, vitest, prisma, api-report, dataset, where a fresh workspace has api-report and dataset right after test.
  - The order changes a target only where two plugins give one project the same target name. `@zukhruf/nx/prisma` gives `generate`, `migrate`, `migrate:check`, `migrate:create`, `deploy`, `reset` and `pull`. With the options that `react-app` writes, `@nx/vite/plugin` gives `build`, `serve`, `dev`, `preview`, `serve-static`, `typecheck`, `build-deps` and `watch-deps`, and `@nx/vitest` gives `test`, `test-ci` and one `test-ci--<file>` for each test file. No name is in two of these lists. `@nx/js/node` gives the names that a script sets with `@nx-target-name`, so a script named, for example, `deploy` in a db package would meet the one of prisma.
- **Some lists still get another order, and the code has no special case for them:**
  - `@zukhruf/nx/opentofu` goes before the web plugins in a repo with no format plugin, where it went last. It goes after an `@nx/eslint/plugin` or `@zukhruf/nx/lint` entry that a person put behind the format plugin. An entry that an old `dokploy` left last stays there.
  - `@nx/js/node` goes last, behind the web plugins, where an old `dokploy` left `@zukhruf/nx/opentofu` last in a repo without `init`.
  - A `react-app` in a workspace whose `@nx/vite/plugin` entry has an `include` gets `vite (include), vitest, vite`, where it got `vite (include), vite, vitest`: a plugin with several entries counts at its first one.
  - A plugin that the order does not list has no place of its own, so a new entry no longer goes behind it when it stands last. With `init`, then `@nx/jest/plugin` added last, then `react-app`, the list ended with jest, vite, vitest, and now ends with vite, vitest, jest. Nx takes the later of two plugins that give one target, so a project with a Jest config and Vitest tests in its Vite config gets `test` from Jest, not from Vitest (by reading, not run). A repo that wants the other result moves its own entry.
- The same holds for the prisma generator: `@zukhruf/nx/prisma` goes after the last listed plugin, not at the end. Its result is the same as before unless an unlisted plugin stands last. dataset, tsx gives dataset, prisma, tsx, where it gave dataset, tsx, prisma. That list is real, because released versions of `node-app` left `@nx/js/tsx` last.
- The 0.8.639 migration now writes `NODE_NO_WARNINGS=1` too, with the lines that the generator exports. A workspace that went from below 0.8.639 to a release from 0.8.731 until this change, with the `logging.ts` that `node-app` wrote, never runs it again, and prints each Node warning twice. It gets no migration, because no known workspace is in that state (Meddit, factory and semantic-layer, checked on 2026-12-25). The fix by hand is `"NODE_NO_WARNINGS": "1"` in `options.env` of the `serve` target, and `ENV NODE_NO_WARNINGS=1` in the last stage of the Dockerfile.

## Confirmation

- The tests are `src/migrations/baselines.test.ts` (one test for each baseline), `src/testing/baseline.test.ts` (the rules of the comparison), and for the order `nx-json.test.ts` of `init`, `node-app/project`, `react-app` and `dokploy`, with the tests of the 0.8.561, 0.8.676 and 0.8.730 migrations. They ran on 2026-12-25 in the whole `nx:test`: 1,466 tests in 113 files, and all passed. The numbers above come from probe scripts that call the same code.
- The 0.8.730 migration against the one before #10171, over 28 named and 8,000 random lists, each with tsx used and unused: 16,056 comparisons, no difference.
- Leading tools: Angular CLI commits a project of an old release and updates it in its end-to-end tests (`tests/e2e/assets/20.0-project`), which is the model for the committed baselines. [rn-diff-purge](https://github.com/react-native-community/rn-diff-purge) keeps one untouched generated app for each release. No tool was found that compares a migrated workspace with a fresh one in a test: that comes from ADR 0017.
