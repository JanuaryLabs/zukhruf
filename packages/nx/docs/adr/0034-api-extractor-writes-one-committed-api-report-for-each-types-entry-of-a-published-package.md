# API Extractor writes one committed API report for each types entry of a published package

Status: Accepted 2026-12-15 (backlog #8368).

Amended 2026-12-16 (#8742 G7): the compiler takes the `lib` of the project's tsconfig.lib.json, as TypeScript resolves it with its `extends`, instead of a fixed `lib: ["esnext"]`; a project with no lib gets the compiler's default for its target, as tsc does. A consumer of a package whose API names a global of another lib compiles with that lib too: @zukhruf/shell's `ShellParser` takes a `WebAssembly.Module`, which only the dom lib declares (@types/node 26 has no WebAssembly namespace), and API Extractor stopped at it with "Unable to follow symbol for WebAssembly" under esnext alone. Since a change of only that lib must run the check again, the inputs of `api-report` hold the project's tsconfig.lib.json and each file that it `extends`, which the plugin resolves with TypeScript because Nx has no input that follows `extends` (as @nx/js/typescript lists them for a build): a file of the workspace by its path, a tsconfig installed from npm by the lockfile entry of its package.

Decision-makers: the owner, who chose API Extractor and one committed report for each entry point on #8368 (final), with a check in the pre-push Build that fails on a stale report. The implementer session of #8368 step 5a decided the rest from the sources and the probes below: the two targets, the report path rule, the in-memory configuration and its compiler and message settings.

A change of the public API of a published package reaches every host at the next push, because each push releases (root ADR 0007). No step of a commit shows that change today: the diff of a `.ts` file does not say which of its lines are public. A file that holds the public API of each entry point makes the change a diff that a reviewer and a commit-msg step can read.

Microsoft's API Extractor is the leading tool for this: rushstack commits 66 `.api.md` reports for its 82 published projects, and its own build fails a CI run whose report is stale. It reads the declaration files of the build, so it sees the API that npm ships, not the source.

## Decision

`@zukhruf/nx/api-report` is an inference plugin. It gives two targets to each project root whose `package.json` is not `private`, has a `name`, and has an `exports` entry whose top-level `types` condition names a declaration file (`.d.ts`, `.d.mts` or `.d.cts`):

- `api-report` checks. It runs API Extractor in production mode (`localBuild: false`) on each entry, prints the diff of each report that differs, and fails when a report differs, is missing, or has no entry. It writes nothing in the project, so Nx caches it, with no outputs.
- `api-report:update` writes. It runs API Extractor with `localBuild: true`, which writes each report that differs, and it deletes each report in `etc/` that no entry gives. Nx never caches it.

Both depend on the project's `build`. The inputs of `api-report` are the project's `package.json`, its `etc/*.api.md`, the declaration files of the build's outputs (`dependentTasksOutputFiles`), and the runner: its files in a workspace that holds `@zukhruf/nx` as source, else the lockfile entries of `@zukhruf/nx` and `@microsoft/api-extractor`.

**One report for each entry.** The report of an entry is `<project root>/etc/<unscoped package name>[.<subpath>].api.md`, where the subpath drops its `./` and writes each `/` as `-`. The entry `.` has no subpath. So `@zukhruf/nx` gives `etc/nx.format.api.md`, `etc/nx.test.api.md`, `etc/nx.lint.api.md`, `etc/nx.opentofu.api.md`, `etc/nx.prisma.api.md` and `etc/nx.api-report.api.md`, and `@zukhruf/mutex` gives `etc/mutex.api.md` and `etc/mutex.sqlserver.api.md` among others. `etc/` and `<unscopedPackageName>` are API Extractor's own defaults (`api-extractor-defaults.json`: `reportFolder` and `reportFileName`). Two subpaths that give one file, such as `./a-b` and `./a/b`, stop the run with an error that names both.

**A subpath pattern stands for each built file it matches.** The runner reads `exports` after the build. An entry such as `"./*": { "types": "./dist/lock-stores/*/index.d.ts" }` gives one entry for each built file that the pattern matches, and an exact key or a pattern with a longer prefix wins over it, as Node resolves `exports`. So in `@zukhruf/mutex`, `"./remote": null` hides a built `dist/lock-stores/remote/index.d.ts` from `"./*"`.

**The configuration is an object in the runner.** The runner calls `ExtractorConfig.prepare` with an in-memory `configObject` and `Extractor.invoke`, the API that API Extractor documents for this ("Prepares an `ExtractorConfig` object using a configuration that is provided as a runtime object, rather than reading it from disk", `ExtractorConfig.prepare`). No project gets an `api-extractor.json`. The object turns off the `.d.ts` rollup, the doc model and the TSDoc metadata file, and keeps only the API report, with LF line ends. API Extractor writes each report to its temp folder before it compares (`Extractor.js` `_writeApiReport`), also in production mode, so the plugin gives the runner `--temp-folder=<workspace root>/node_modules/.cache/@zukhruf/nx/api-report/<project root>`, outside every project, as the failed-first state of the test target is ([ADR 0027](./0027-the-test-runner-runs-the-tests-that-failed-in-the-last-run-first-then-the-rest-each-test-once.md)): the check writes nothing in the project ([ADR 0002](./0002-a-check-never-writes.md)).

**The compiler sees the package as a consumer does.** The program holds only the entry and what it imports, with `module: nodenext`, `lib: ["esnext"]`, `skipLibCheck` and `types: ["*"]`. API Extractor 7.61.0 bundles TypeScript 6.0.3, whose default `types` is `[]`: it loads no `@types` package, and API Extractor then stops at a global of `@types/node` with "Unable to follow symbol for "NodeJS"" (or `Buffer`, `AbortSignal`). `["*"]` loads each `@types` package that the project sees, as TypeScript 5 did.

**The report holds the shape of the API.** Compiler errors fail both targets. Of API Extractor's own messages, only `ae-forgotten-export` (a type that the API uses and no entry exports) goes into the report, as a note; the others, such as a missing release tag, and every TSDoc message, are off. No zukhruf package writes release tags or TSDoc, and that is a different decision.

## Considered Options

- **One `api-report` target with an `--update` flag.** Lost: Nx caches by inputs and arguments, not by what a run did. An `--update` run that writes a report, then `git restore` of that report, then the same `--update` run hits the cache of the first and writes nothing. A target that writes needs `cache: false`, and the check needs `cache: true`, so they are two targets, as `format` and `format:check` are ([ADR 0002](./0002-a-check-never-writes.md)).
- **A new folder in the OS temp folder for each run.** Lost: zukhruf's `zukhruf/no-raw-temp-directory` rule asks for `TemporaryFiles` of `@zukhruf/fs` instead of `mkdtemp`, and that would be one more dependency of `@zukhruf/nx` at run time. The cache folder is already the home of the state of a target.
- **An `api-extractor.json` in each project.** Lost: each project would hold the same file, and a change of a setting would be a change of every project. API Extractor's `prepare` takes the object.
- **The project's own `tsconfig.json`.** Lost: a host's `tsconfig.json` may include its source files, which the program would then load, and its options are those of the build, not of a consumer.
- **A hand-written diff of the public exports.** Lost: API Extractor already follows each re-export to its declaration, prints a type that the API uses and no entry exports, and diffs the report.
- **A report only for the `.` entry.** Lost: most zukhruf packages ship their API in subpaths (`@zukhruf/nx` has no `.`).

## Consequences

- A project with a published types entry gets two more targets. Its first `api-report:update` writes `etc/`, which the repo commits.
- `format:check` runs `prettier --check {projectRoot}`, which also reads `etc/*.api.md`; API Extractor does not format its reports with Prettier, so a workspace lists `**/etc/*.api.md` in `.prettierignore`.
- `@microsoft/api-extractor` is a dependency of `@zukhruf/nx`, pinned to 7.61.0, so a host runs the version that its reports were written with.
- An `exports` entry that names its types only in a nested condition, such as `{ "import": { "types": … } }`, gets no report. No zukhruf package has one.

## Confirmation

- `src/api-report/plugin.test.ts`: the targets of a published package with two types entries, and none for a private package or one with no types entry; a check that fails on a changed export and writes nothing, then passes after `api-report:update` writes `etc/a.api.md` and `etc/a.sub-path.api.md`; a report with no entry that fails the check and that `api-report:update` deletes. Each test was proven by mutation (`mutate.mjs`).
- A probe on 2026-12-15 ran the check on the build of each of the 42 zukhruf packages with a `dist`: every one ran with no error. With `types` at its default, `mutex` stopped with "Unable to follow symbol for "AbortSignal"", and with the DOM lib added, 7 still stopped at `Buffer` or `NodeJS` (`chaos`, `docker`, `git-hooks`, `net`, `process`, `rpc`, `ssh`). A TypeScript 6.0.3 program of `export declare const e: NodeJS.ProcessEnv;` loads 0 files of `@types/node` with the default `types` and 83 with `["*"]`.
- `@microsoft/api-extractor` 7.61.0: `lib-esm/api/ExtractorConfig.js` `prepare`, `lib-esm/api/Extractor.js` `invoke` and `_writeApiReport`, `lib-esm/schemas/api-extractor-defaults.json`.
