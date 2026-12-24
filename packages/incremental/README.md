# @zukhruf/incremental

A program that makes files in steps, such as an evaluation that runs systems, asks a model for judgments and scores the runs, repeats every step at each call. A step that takes an hour or costs money must not run again when nothing it used changed. A step that must run again must not be skipped. This package runs such steps as stages: each stage declares the files it reads, the files it writes, the settings that change its result, and the modules of its code. The package orders the stages by their files, and runs a stage only when a fingerprint of what it used changed since its last run. It records each run in a lock file, so the next process knows what the last one used.

This is an incremental build in the sense of Make, Gradle and DVC, for in-process functions. The name names the defining property: a stage runs again only when what it used changed.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/incremental
```

This program declares three stages. `run:bm25` ranks a corpus. `judge` asks a paid model to grade the ranked documents, so it is a manual stage. `score` reads the run and the judgments, and writes the score.

```ts title="stages.ts"
import { Pipeline, type Stage } from '@zukhruf/incremental';

import { judgePairs } from './judge.ts';
import { scoreRun } from './score.ts';
import { rankWithBm25 } from './systems/bm25.ts';

const stages: Stage[] = [
  {
    name: 'run:bm25',
    trigger: 'automatic',
    inputs: [{ glob: 'corpus/*.jsonl' }],
    outputs: ['runs/bm25.txt'],
    definition: { depth: 100 },
    code: [new URL('./systems/bm25.ts', import.meta.url)],
    run: ({ inputs, signal }) => rankWithBm25(inputs, 'runs/bm25.txt', signal),
  },
  {
    name: 'judge',
    trigger: 'manual',
    inputs: ['runs/bm25.txt'],
    outputs: ['judgments'],
    definition: { pool: 20, model: 'claude-haiku-5-5', prompt: 'umbrela' },
    code: [new URL('./judge.ts', import.meta.url)],
    run: ({ signal }) => judgePairs('runs/bm25.txt', 'judgments', signal),
  },
  {
    name: 'score',
    trigger: 'automatic',
    inputs: [
      'runs/bm25.txt',
      { glob: 'judgments/*.json', exclude: ['judgments/*.batch.json'] },
    ],
    outputs: ['scores/bm25.txt'],
    definition: { measures: ['ndcg_cut_10'] },
    code: [new URL('./score.ts', import.meta.url)],
    run: ({ signal }) => scoreRun('runs/bm25.txt', 'judgments', signal),
  },
];

const pipeline = new Pipeline({
  root: import.meta.dirname,
  lock: 'incremental.lock.json',
  stages,
});

for await (const event of pipeline.run({ targets: ['score'] }))
  console.log(event.type, event.stage);
```

The first call runs `run:bm25`, then `score`. It does not run `judge`: a manual stage runs only as a target, so `score` reads the judgments folder as it is. A second call with no change runs nothing and gives a `skip` event for each stage. To grade new documents, call `pipeline.run({ targets: ['judge'] })`.

## Declare a stage

A stage is data with one function. Each field says one thing that the stage uses or makes:

| Field        | What it is                                                                                                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`       | Unique in the pipeline. A target names a stage by it.                                                                                                                                          |
| `trigger`    | `'automatic'`: runs when it is stale and selected. `'manual'`: runs only when it is a target ([ADR 0004](./docs/adr/0004-every-cycle-is-refused-and-a-manual-stage-runs-only-as-a-target.md)). |
| `inputs`     | Paths and globs under the root. A path to a folder holds every file under it. A glob with no match is a valid, empty input.                                                                    |
| `outputs`    | Paths of files and folders under the root that the stage writes. Each must exist after the run.                                                                                                |
| `definition` | A JSON value of the settings that change the result beyond the files, such as a model name or a depth. It is hashed as canonical JSON (RFC 8785, with the npm package `canonicalize`).         |
| `code`       | The entry modules of the code that the stage runs, at least one. The package fingerprints their static import closure.                                                                         |
| `run`        | The work. It gets the input files that the package fingerprinted, a signal, and the stage's identity.                                                                                          |

- **A file that a stage reads with `fs` is an input.** Declare it, or a change of it changes nothing. Code is the modules of `code` and what they import.
- **Settings that the code reads from elsewhere go in the definition.** A collection that a stage loads through its declaration, and not as a file, is in neither its inputs nor its code. Put its snapshot id in the definition.
- **A stage whose result depends on the runtime puts it in the definition.** Node's version, the platform and the architecture are not part of a stage's fingerprint, so a committed lock stays valid on another machine and after a Node upgrade, as in Nx, Turborepo, Bazel, DVC and Gradle. A stage whose output changes with them names the values it depends on, such as `definition: { model: 'bm25', node: process.versions.node.split('.')[0], platform: process.platform }`, and is stale when one of them changes, with the reason `definition`.
- **A stage that reads its own earlier outputs does not declare them as inputs.** A judge that adds to its judgments folder reads the files of its last runs. Those files are its outputs, so an edit or a deletion of one makes the stage stale through its output fingerprints (DVC calls such an output `persist`). Declared as an input, the folder would be a cycle of the stage with itself, and the constructor refuses it.

## Order the stages by their files

The order comes from the files only ([ADR 0003](./docs/adr/0003-the-order-of-the-stages-comes-from-their-files-only.md)). A stage that reads a path that another stage writes runs after that stage:

- An input and an output overlap when one path is the other, or one is inside the other. A folder output orders a reader of a file inside it.
- A glob input overlaps an output when the output is inside the glob's literal base (the leading folders with no pattern character), or is a folder that holds that base. Each path that the glob matches is inside its base, so the order needs no `path.matchesGlob`; an output that the glob or its `exclude` would skip still orders its reader, which errs on the safe side.
- Stages with no file between them keep the order of the list.

The constructor refuses a list that cannot be ordered, with every problem at once: a name used twice, two stages that write one path, an output inside another output, a path that is absolute, goes outside the root through `..` or is the root itself (the lock's path too), a stage that reads its own output, and a cycle. Every cycle is refused, also one through a manual stage. DVC, doit, go-task, Gradle, Bazel, Nx, Turborepo and wireit refuse one; Make drops the edge with a warning ([ADR 0004](./docs/adr/0004-every-cycle-is-refused-and-a-manual-stage-runs-only-as-a-target.md)).

## Select what to run

- **No selection** selects every automatic stage, as `dvc repro` with no target does.
- **Targets** select the named stages and the automatic stages upstream of them. Nothing downstream of a target runs.
- **A manual stage** is selected only as a target. When it is upstream of a target and not a target, it does not run: its outputs are read as they are, as DVC reads a frozen stage's outputs. Its own upstream is not selected through it.

A target that names no stage is an `UnknownTargetError`, which names the known stages.

## Plan before you run

`plan` is a dry run. It reads the lock and the files, runs nothing and writes nothing. It gives a `Plan`: one step for each selected stage, in run order.

| Step   | Meaning                                                                      |
| ------ | ---------------------------------------------------------------------------- |
| `skip` | The stage is up to date.                                                     |
| `run`  | The stage is stale. The step has every reason.                               |
| `hold` | A manual stage that is not a target. It never runs. The step has its status. |

`Plan#toString()` gives one line for each step, and `Plan#toJSON()` the steps as data. `pipeline.graph()` gives the stages and files as nodes and edges: the stages in run order, a `writes` edge from a stage to each of its outputs, and a `reads` edge to a stage from each output that its input overlaps, or from the input's own node when no stage writes it. `StageGraph#toMermaid()` gives a Mermaid `flowchart TD` with the flowchart symbols of ISO 5807: an automatic stage is a rectangle (a process), a manual stage an inverted trapezoid (a manual operation, Mermaid's `manual` shape), and a file or glob a parallelogram (data, Mermaid's `in-out` shape). The package prints nothing: the host prints what it chooses ([ADR 0006](./docs/adr/0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md)).

## Know why a stage is stale

A stage is up to date when its lock entry matches what it uses now. The package compares in DVC's order, and reports every reason, not only the first ([ADR 0005](./docs/adr/0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md)):

| Reason           | When                                                                                                                                                                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `never-run`      | The lock has no entry for the stage.                                                                                                                                                                                                                                                      |
| `lock-format`    | The lock was written in a format version that the package does not read. A lock of format 1 is read and migrated (see "Commit the lock file").                                                                                                                                            |
| `definition`     | The canonical JSON of the definition has another sha256.                                                                                                                                                                                                                                  |
| `module`         | A module of the code closure that is not under `node_modules` is new, modified or deleted.                                                                                                                                                                                                |
| `package`        | A package that the closure reaches, or a package that it depends on in the installed tree, is `new`, `deleted`, or `modified` (other installed bytes, with both hashes and the version now), or `migrated`: a lock of format 1 recorded it at another version than the one installed now. |
| `untracked-code` | The closure cannot be known: an `import()` of an expression, a specifier that does not resolve, a URL that is not a file, a module that Node runs as CommonJS, or a call that requires. The stage is stale at every call.                                                                 |
| `input`          | An input file is new, modified or deleted.                                                                                                                                                                                                                                                |
| `output`         | An output file is modified or deleted.                                                                                                                                                                                                                                                    |
| `upstream`       | A stage upstream will run. The run checks this stage again after it.                                                                                                                                                                                                                      |

The input fingerprints are taken before the stage runs, and the output fingerprints after it. An input edited during a run is thus stale at the next call.

## Run the stages

`run` takes the pipeline's file lock, then runs the plan one stage at a time, and gives an `AsyncIterable<RunEvent>`. A `for await` reads the events, and `event.type` narrows each one. For the stream operators of Node, such as `filter` and `take`, wrap it as `Readable.from(pipeline.run(), { highWaterMark: 0 })`. Without `highWaterMark: 0`, the wrap reads a second event ahead, so a host that stops at a `done` has already started the next stage.

| Event    | Meaning                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------ |
| `skip`   | The stage is up to date.                                                                         |
| `start`  | The stage starts, with its reasons.                                                              |
| `done`   | The stage ended, wrote each output, and its entry is in the lock.                                |
| `cutoff` | An upstream stage ran but wrote the same bytes, so this stage stays up to date and does not run. |

- The status of each stage is computed again just before it, so an upstream stage that wrote the same bytes cuts the run off there (early cutoff).
- After each stage, the lock is written again with `atomicWrite` of `@zukhruf/fs`, as DVC writes `dvc.lock` after each stage.
- A stage that throws, or that does not write a declared output, ends the stream with `StageFailedError`. The lock keeps the stages before it. The failed stage keeps its old entry, and no stage after it runs.
- The `signal` stops the run before the next stage, and the running stage gets it. An abort ends the stream with the signal's reason, between two stages and during one, as Node's functions that take a signal end; the aborted stage writes no lock entry. A stage that throws while the signal is not aborted fails as `StageFailedError`, with its error as the `cause`.
- A manual stage that is not a target gives no event: it never runs, and `plan` shows it as `hold`.
- The lock is written after each stage that ran. A run in which every stage is skipped or cut off does not write it, unless the lock was of format 1: the run writes it in format 2 before any stage.
- The file lock `<lock>.lock` is a SQLite file that stays beside the lock. The host keeps it out of git.
- The package never deletes an output, before or after a run ([ADR 0008](./docs/adr/0008-the-package-never-deletes-an-output.md)).
- A stage gets its `identity`. A stage with tracked code gets `{ kind: 'tracked', fingerprint }`: the sha256 of the canonical JSON of the definition, modules, packages and inputs that its lock entry records after the run, without the outputs. A stage that keeps partial progress, such as a journal of the queries it answered, keys it by this fingerprint, so a stage that failed reads its progress when it runs again, and a changed stage never reads the progress of an earlier one. A stage with untracked code gets `{ kind: 'untracked' }` and keeps no partial progress, as DVC keeps no run-cache for an `always_changed` stage ([ADR 0012](./docs/adr/0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md)).

## Commit the lock file

The lock file is the record of what made each output: for each stage, the hash of its definition, the hash of each module, the hash of the installed bytes of each package, and the hash of each input and output file. A result traces back through the lock to the files and the code that made it, and to each earlier stage. This works only when the host commits the lock to git, as DVC users commit `dvc.lock`. A host that does not commit its outputs still has their hashes in the lock of each commit.

```json
{
  "version": 2,
  "stages": {
    "run:bm25": {
      "definition": "sha256:…",
      "modules": { "systems/bm25.ts": "sha256:…" },
      "packages": { "better-sqlite3": "sha256:…" },
      "inputs": { "corpus/docs.jsonl": "sha256:…" },
      "outputs": { "runs/bm25.txt": "sha256:…" }
    }
  }
}
```

- The stage names and the keys of `modules`, `packages`, `inputs` and `outputs` are sorted, and each entry has its fields in the order above, as JSON indented by two spaces with a newline at the end. A run that changed nothing writes the same bytes, so git shows no diff.
- `modules`, `packages`, `inputs` and `outputs` are four snapshots of `@zukhruf/snapshot-differential`. Their keys are plain paths and package names, as in `dvc.lock`, so a git diff of the lock reads plainly; at the boundary each becomes the differential's key, the JSON array of the primary key values ([ADR 0009](./docs/adr/0009-the-lock-compares-its-snapshots-with-zukhruf-snapshot-differential.md)).
- A stage that the list no longer declares has no entry after the next write. DVC keeps such an entry: `dump_stages` updates the stages it is given and drops none ([`dvc/dvcfile.py` lines 427-453](https://github.com/iterative/dvc/blob/3.67.1/dvc/dvcfile.py#L427-L453), DVC 3.67.1), and `dvc remove` drops one.
- The lock's path is an input of the `Pipeline`, under its root. Its file lock is `<lock>.lock` beside it.
- A lock of format 1 recorded each package by its version. The package reads it and migrates each entry against the packages installed now: a package installed at the recorded version counts as unchanged, and takes the hash of its installed bytes; a package at another version is a `package` reason with the change `migrated`, which names both versions. So a lock of format 1 makes no stage stale by its format alone. A run writes the lock in format 2, with every entry it holds, also of a stage it did not select ([ADR 0011](./docs/adr/0011-a-package-is-fingerprinted-by-its-installed-bytes.md)). A package that the migration found at another version keeps its old version in place of the hash, such as `"pkg": "0.9.0"`, until its stage runs: a value with no `sha256:` prefix is a version of format 1, so every later plan still says `migrated` with both versions. A stage whose code does not parse keeps its entry of format 1 as it is, and does not fail a run that does not select it.

## How the package knows the code of a stage

- **Own code by content.** The package resolves the static imports of each entry module, with the export conditions of the running process, as the process resolves them. A module whose real path has no `node_modules` segment is own code, and its sha256 is in the lock. A workspace package behind a symlink is own code too, because its version does not change when its source does.
- **Packages by their installed bytes.** A module under `node_modules` is a package: its name and version come from its `package.json`, and the walk of the source stops there. The package then walks the installed tree from that package, through each `dependencies` and `peerDependencies` entry resolved from its folder (one that is not installed is left out), and records every package it reaches by the hash of its installed bytes, so a change of a nested package is seen, and a release that bumps a version but ships the same files is not ([ADR 0011](./docs/adr/0011-a-package-is-fingerprinted-by-its-installed-bytes.md)). Gradle hashes the jars of a runtime classpath in the same way.
- **The hash of a package** is the sha256 of the JSON list of its files, sorted by their POSIX path in the package's folder, each as `[path, "sha256:…"]`. Every file counts, also data, a native addon or a README, since a package can read any of them. A file of up to 64 MiB is read whole, a larger one streamed. A `node_modules` folder inside the package is left out: each package in it that the code reaches is recorded under its own name. A symbolic link is recorded by its text, `link:<target>`, and not followed. The `package.json` is hashed as canonical JSON (RFC 8785) without `version`, `dependencies`, `devDependencies`, `optionalDependencies` and `peerDependencies`: a release rewrites them, and their ranges do not decide what runs. The installed tree does: each installed dependency and peer dependency is hashed on its own, a development dependency never runs, and an optional dependency is not walked (see "Not the runtime"). Each package is hashed once in a plan or a run, for every stage that reaches it. The version stays in each `package` reason for people.
- **Not the runtime.** Node's version, the platform and the architecture are left out, so a lock committed on one machine is valid on another. A stage that depends on them puts them in its definition (see "Declare a stage", [ADR 0010](./docs/adr/0010-the-runtime-is-not-part-of-a-stages-fingerprint.md)). Two limits follow from hashing installed bytes. The `optionalDependencies` are not walked: they are mostly native bindings named for a platform (`@oxc-parser/binding-linux-x64-gnu`), which would give a lock a key for each machine, so a change of an optional native binding is not seen. And bytes that a package writes into its own folder count: an install script that builds or downloads a platform binary, or a model cache such as the `.cache` folder of `@huggingface/transformers`, makes the stages that reach the package stale on another machine, or after their own run. No current host reaches such a package.
- **What cannot be known is stale.** An `import()` of an expression, an unresolved specifier or a non-file URL makes the stage stale at every call, with the reason `untracked-code`. So does an own module that Node runs as CommonJS (`why: 'commonjs'`), and a call of `require`, of `createRequire` or of a member named `require` in an ES module (`why: 'require'`, with the call's text): the package follows ESM loads only. A module is CommonJS by Node's rule: a `.cjs` or `.cts` file, or another file whose nearest `package.json` says `"type": "commonjs"`, or has no `"type"` and the file has no `import` or `export` (Node's syntax detection). Gradle turns off caching for code that it cannot identify, and wireit runs a script that is not fully tracked at every call.

- **Several installed copies of one package** are one key with the hashes sorted and joined by `, `, such as `"semver": "sha256:…, sha256:…"`, so the lock keeps one key per name; a reason joins their versions in the same way, such as `6.3.1, 7.7.2`.
- **A module outside the root**, such as a workspace package beside it, has a path with `..` from the root, such as `../../packages/retrieval/src/index.ts`.

The package resolves with `oxc-resolver`, and reads the imports of a module with `oxc-parser` ([ADR 0005](./docs/adr/0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md), "Changed"). It gives the resolver the conditions that the process resolves an `import` with, which Node gives only to a resolve hook: the package registers a sync hook with `module.registerHooks` for one `import.meta.resolve('node:path')`, reads `context.conditions` (Node's own `node`, `import`, `module-sync` and `node-addons`, then each `--conditions` of the flags and of `NODE_OPTIONS`) and removes the hook. A relative specifier needs its extension, and the legacy `main` of a package with no `exports` looks up index files, as Node's ESM loader does. An `import type` or `export type` is erased by Node, so it is not followed. Node cannot resolve another module's imports in-process: `import.meta.resolve(specifier, parent)` ignores `parent` without a flag.

## Errors

| Error                  | When                                                                                                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `InvalidPipelineError` | The constructor got a list that cannot be ordered: a name used twice, two writers of one path, nested outputs, a path outside the root, a cycle. `problems` lists each one. |
| `UnknownTargetError`   | A target names no stage. `known` lists the stage names. A command line answers it as a usage error.                                                                         |
| `StageFailedError`     | A stage threw, or did not write a declared output. `stage` names it. `cause` is the stage's own error, or a `MissingOutputError`.                                           |
| `MissingOutputError`   | The `cause` of a `StageFailedError`: `path` is the declared output that is not there after the run.                                                                         |
| `LockFileError`        | The lock file is not JSON, or not of this package's shape. A person reads it, or deletes it. `path` names it.                                                               |
| `PipelineBusyError`    | Another run holds the pipeline's file lock. `lock` names the file.                                                                                                          |

## What the package does not do

- **It restores no output from a cache.** Outputs stay in the working tree, and a stale stage runs. Bazel's content-addressed store, DVC's run cache, Nx and Turborepo restore outputs; this package does not.
- **It runs no shell commands.** A stage is an in-process function, as a python-action of doit is. A host that needs a command closes a function over it.
- **It does not watch files.** Each call plans from the disk and the lock.
- **It does not compare modification times.** A checkout or a copy changes them. It compares sha256 fingerprints of the content.
- **It never deletes an output** ([ADR 0008](./docs/adr/0008-the-package-never-deletes-an-output.md)).
- **It runs one stage at a time.** Parallel stages, as Make's `-j`, wait for a need.
- **It takes no glob as an output.** Two output globs cannot be checked for overlap by their paths. Outputs are files and folders, as in DVC, Gradle, Bazel and MSBuild.
- **It has no order by name.** No `dependsOn`: a stage that must run after another without a file between them is not a relation of this package ([ADR 0003](./docs/adr/0003-the-order-of-the-stages-comes-from-their-files-only.md)).

## Who uses it

| Consumer                                                                                                                       | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Record |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| capricious `@capricious/stages` (was `@capricious/cli` until capricious 3191bc0, and retrieval-eval `packages/retrieval-eval`) | Since 0.8.427 (retrieval-eval 0b0c8eb); in capricious since b2e6d2c (2026-12-13). `Stages.from` gives the stages of the evaluations and comparisons of a folder (`packages/stages/src/stages.ts`). Each method of the `Root` that `openRoot` gives builds one `Pipeline` with the lock `<root>/capricious.lock.json` (`buildPipeline`, `packages/stages/src/root.ts`). `Root.plan` and `Root.graph` return the plan and the graph, and the bin of `@capricious/cli` prints them. `run`, `judge`, `judge-check`, `score`, `compare` and `report` run targets. SciFact runs on it (retrieval-eval 2ccc09e), and agent-backlog too: retrieval-eval `apps/scifact` and `apps/agent-backlog` run the bin `capricious` (retrieval-eval feca721). Its run stage reads `StageContext.identity` to key its resume journal, and keeps none when the identity is `untracked` (capricious b9cf457, [ADR 0012](./docs/adr/0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md)). | #7756  |

The stages of `@capricious/stages` (one per split of a collection since capricious ADR 0006, 2026-12-15), with no fill stage (retrieval-eval 69d6304: the judge's hole search and the score compute the filled qrels in memory from the answer key, every judgments file and the collection's grade scale, retrieval-eval 51dfc87):

| Stage                                         | Trigger   | Inputs                                                                                                                                       | Outputs                                                                                                 | Definition                                                             | Code                                                                                                                                       |
| --------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `run:<collection>@<split>/<system>`, one each | automatic | none; the collection is in the definition                                                                                                    | `runs/<collection>/<split>/<system>.txt` and its speed record `runs/<collection>/<split>/<system>.json` | `{ depth, collection: <snapshot id> }`                                 | the stages module, the module that each worker runs (`OnWorkers.modules` of `@capricious/run`, `serve.ts`), the system's, the collection's |
| `judge:<collection>@<split>/<judge>`          | manual    | the run files of every evaluation of that collection and judge; it reads its earlier judgments files as its outputs                          | the folder `judgments/<collection>/<split>/<judge>`                                                     | `{ pool, model, providerOptions, prompt, collection: <snapshot id> }`  | the stages module, the judge's, the collection's                                                                                           |
| `score:<evaluation>@<split>`                  | automatic | the run files, `{ glob: 'judgments/<collection>/<split>/<judge>/*.json', exclude: ['judgments/<collection>/<split>/<judge>/*.batch.json'] }` | `scores/<evaluation>/<split>/<system>.txt` each                                                         | `{ measures, scale, collection: <snapshot id> }`                       | the stages module, the evaluation's                                                                                                        |
| `judge-check:<collection>@<split>/<judge>`    | manual    | the run files of every evaluation of that collection and judge                                                                               | the folder `judge-checks/<collection>/<split>/<judge>`: the pairs that people graded                    | `{ pool, model, providerOptions, prompt, collection: <snapshot id> }`  | the stages module, the judge's, the collection's                                                                                           |
| `agreement:<collection>@<split>/<judge>`      | automatic | the judge-check folder's `*.json` less `*.batch.json`, and the run files when 5 or more systems pool it                                      | `agreements/<collection>/<split>/<judge>.json`: kappa, alpha and tau of the judge against people        | `{ pool, model, providerOptions, prompt, collection: <snapshot id> }`  | the stages module, the judge's, the collection's                                                                                           |
| `compare:<comparison>`                        | automatic | the scores files of the comparison's systems                                                                                                 | `verdicts/<comparison>.json`                                                                            | `{ design, test }`                                                     | the stages module                                                                                                                          |
| `report:<comparison>`                         | automatic | the scores files, run files and speed records of the comparison's systems, and its verdicts file                                             | `reports/<comparison>.html`                                                                             | `{ past, speeds, higherIsBetter }`; the verdicts file holds the design | the stages module                                                                                                                          |

`score` reads the judgments folder that `judge` writes, so `judge` orders before `score`. A target `score:<evaluation>@<split>` does not run the manual `judge`: it reads the judgments as they are.

## The same concepts in other systems

| This package      | Other systems                                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stage             | DVC stage; go-task, doit and Gradle task; MSBuild, Make and Bazel target                                                                                  |
| Inputs, outputs   | Gradle and MSBuild `Inputs`/`Outputs`; DVC `deps`/`outs`; go-task `sources`/`generates`; doit `file_dep`/`targets`                                        |
| Order by files    | DVC builds its graph from deps inside outs and outs inside deps (`dvc/repo/graph.py` lines 127-151, DVC 3.67.1); Make's prerequisites                     |
| Cycle refused     | DVC `check_acyclic` raises `CyclicGraphError` (`dvc/repo/graph.py` line 152); GNU Make drops a circular dependency with a warning                         |
| Definition        | DVC's `cmd`; doit's `config_changed`; Gradle's task properties                                                                                            |
| Code identity     | Gradle's classpath of a task's actions; Nx and Turborepo hash a project's files and the lockfile                                                          |
| Untracked code    | Gradle's `doNotTrackState`; wireit's "not fully tracked" script; DVC's `always_changed`                                                                   |
| Lock              | DVC `dvc.lock`; go-task `.task/` checksums; doit `.doit.db`                                                                                               |
| Stage fingerprint | DVC's run-cache key, the sha256 of a stage's lock entry with its outputs reduced to their paths (`dvc/stage/cache.py`)                                    |
| Up to date, stale | Gradle and MSBuild "up-to-date"; go-task `method: checksum`; DVC "changed"                                                                                |
| Manual stage      | Bazel's `tags = ["manual"]`, out of wildcard builds; DVC's frozen stage, whose outputs are read as they are                                               |
| Early cutoff      | Mokhov, Mitchell and Peyton Jones, "Build Systems à la Carte" (2018); Bazel's action keys from input digests; DVC checks deps again after an upstream ran |
| Plan              | `dvc status`; `make -n`; `task --dry`                                                                                                                     |
| Run events        | `run()` of `node:test` gives a `TestsStream`                                                                                                              |
| One run at a time | DVC's repository lock; wireit's lock file                                                                                                                 |

## API

```ts
// @zukhruf/incremental

/** A JSON value. A definition is hashed as canonical JSON (RFC 8785: sorted keys, no spaces). NaN, an infinity and a lone surrogate are refused. */
type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** A file or folder path, relative to the root, with "/" on every OS. The disk says whether it is a file or a folder. */
type RelativePath = string;

/** The files that fs.glob matches, less its exclude patterns. No match is a valid, empty input. */
type Glob = {
  readonly glob: string;
  readonly exclude?: readonly string[];
};

type Input = RelativePath | Glob;
type Output = RelativePath;

/** What a stage's run gets. */
type StageContext = {
  readonly signal: AbortSignal;
  /** The input files that the package fingerprinted for this run, absolute, sorted. */
  readonly inputs: readonly string[];
  /** What the stage is for this run, to key partial progress by (ADR 0012). */
  readonly identity: StageIdentity;
};

/** "sha256:" and the hex sha256 of the canonical JSON of { definition, modules, packages, inputs } as the stage's lock entry records them. A stage with untracked code has none. */
type StageIdentity =
  | { readonly kind: 'tracked'; readonly fingerprint: string }
  | { readonly kind: 'untracked' };

type StageFields = {
  readonly name: string; // unique in the pipeline
  readonly inputs: readonly Input[];
  readonly outputs: readonly Output[];
  readonly definition: JsonValue;
  readonly code: readonly [URL, ...URL[]];
  run(context: StageContext): Promise<void>;
};

/** Runs when it is stale and selected: a target, or upstream of a target. */
type AutomaticStage = StageFields & { readonly trigger: 'automatic' };
/** Runs only when it is a target. When it is not, its outputs are read as they are. */
type ManualStage = StageFields & { readonly trigger: 'manual' };

type Stage = AutomaticStage | ManualStage;

type Change = 'modified' | 'deleted' | 'new';

/** Why a stage is stale. */
type Reason =
  | { readonly kind: 'never-run' }
  | { readonly kind: 'lock-format'; readonly found: number }
  | { readonly kind: 'definition' }
  | {
      readonly kind: 'module';
      readonly path: RelativePath;
      readonly change: Change;
    }
  // `before` and `after` are the sha256 of the installed bytes, `version`
  // the version installed now; a deleted package's `before` is the lock's
  // fingerprint of it.
  | {
      readonly kind: 'package';
      readonly name: string;
      readonly change: 'new';
      readonly after: string;
      readonly version: string;
    }
  | {
      readonly kind: 'package';
      readonly name: string;
      readonly change: 'deleted';
      readonly before: string;
    }
  | {
      readonly kind: 'package';
      readonly name: string;
      readonly change: 'modified';
      readonly before: string;
      readonly after: string;
      readonly version: string;
    }
  // A lock of format 1 recorded the package at the version `before`; `after`
  // is the version installed now.
  | {
      readonly kind: 'package';
      readonly name: string;
      readonly change: 'migrated';
      readonly before: string;
      readonly after: string;
    }
  | {
      readonly kind: 'untracked-code';
      readonly module: string;
      readonly specifier: string; // the specifier, the expression of an import(), or the call that requires
      readonly why: 'dynamic' | 'unresolved' | 'not-a-file' | 'require';
    }
  /** A module that Node runs as CommonJS. */
  | {
      readonly kind: 'untracked-code';
      readonly module: string;
      readonly why: 'commonjs';
    }
  | {
      readonly kind: 'input';
      readonly path: RelativePath;
      readonly change: Change;
    }
  | {
      readonly kind: 'output';
      readonly path: RelativePath;
      readonly change: Change;
    }
  | { readonly kind: 'upstream'; readonly stage: string };

type Reasons = readonly [Reason, ...Reason[]];

type Status =
  | { readonly state: 'up-to-date' }
  | { readonly state: 'stale'; readonly reasons: Reasons };

/** One stage of a plan, in run order. */
type PlanStep =
  | {
      readonly action: 'skip';
      readonly stage: string;
      readonly trigger: Stage['trigger'];
    }
  | {
      readonly action: 'run';
      readonly stage: string;
      readonly trigger: Stage['trigger'];
      readonly reasons: Reasons;
    }
  /** A manual stage that is not a target: shown, never run. */
  | {
      readonly action: 'hold';
      readonly stage: string;
      readonly trigger: 'manual';
      readonly status: Status;
    };

class Plan {
  readonly steps: readonly PlanStep[];
  toJSON(): { readonly steps: readonly PlanStep[] };
  toString(): string; // one line for each step: name, action, trigger, reasons
}

type GraphNode =
  | {
      readonly kind: 'stage';
      readonly name: string;
      readonly trigger: Stage['trigger'];
    }
  | { readonly kind: 'file'; readonly path: RelativePath | Glob };

type GraphEdge = {
  readonly from: GraphNode;
  readonly to: GraphNode;
  readonly role: 'reads' | 'writes';
};

class StageGraph {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  toMermaid(): string; // flowchart TD
}

type RunEvent =
  | { readonly type: 'skip'; readonly stage: string }
  | {
      readonly type: 'start';
      readonly stage: string;
      readonly reasons: Reasons;
    }
  | { readonly type: 'done'; readonly stage: string }
  | { readonly type: 'cutoff'; readonly stage: string };

/** Targets by name. No targets: every automatic stage. */
type Selection = {
  readonly targets?: readonly [string, ...string[]];
};

class Pipeline {
  /** Checks the list and builds the graph, with no I/O. Throws InvalidPipelineError. */
  constructor(options: {
    readonly root: string; // the folder that every path is relative to
    readonly lock: RelativePath; // the lock file; its file lock is `<lock>.lock`
    readonly stages: readonly Stage[];
  });

  graph(): StageGraph; // no I/O
  plan(selection?: Selection): Promise<Plan>; // reads, never writes
  run(
    selection?: Selection & { readonly signal?: AbortSignal },
  ): AsyncIterable<RunEvent>;
}

class InvalidPipelineError extends Error {
  readonly problems: readonly string[];
}
class UnknownTargetError extends Error {
  readonly target: string;
  readonly known: readonly string[];
}
class StageFailedError extends Error {
  readonly stage: string; // cause: the stage's error, or a MissingOutputError
}
class MissingOutputError extends Error {
  readonly path: RelativePath;
}
class LockFileError extends Error {
  readonly path: string;
}
class PipelineBusyError extends Error {
  readonly lock: string;
}
```

## What a call does underneath

| Call                  | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new Pipeline({...})` | Normalizes each path to POSIX under the root. Builds an edge from each writer to each reader whose input overlaps its output, also from a manual stage. Sorts the stages with Kahn's algorithm, ties in list order. Throws `InvalidPipelineError` with every problem at once. No I/O.                                                                                                                                                             |
| `graph()`             | Gives the nodes and edges that the constructor built.                                                                                                                                                                                                                                                                                                                                                                                             |
| `plan(selection)`     | Checks the targets. Selects the targets and the automatic stages upstream of them. Reads the lock. For each stage in order, compares the lock entry with the definition, the code closure, the inputs and the outputs, and collects every reason. A stage downstream of one that will run gets `upstream`. Writes nothing.                                                                                                                        |
| `run(selection)`      | `FileLock.tryLock()` of `@zukhruf/fs` on `<lock>.lock`, else `PipelineBusyError`. For each selected stage in order: computes the status again; up to date gives `skip`, or `cutoff` when an upstream stage ran in this call; stale fingerprints the code and the inputs, calls `run`, checks each output, fingerprints the outputs, then writes the lock with `atomicWrite`. A throw or a missing output ends the stream with `StageFailedError`. |

## Why not an npm package

| Candidate                            | Last release | Downloads a week   | Why not                                                                                                                                                                                                                                                    |
| ------------------------------------ | ------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| wireit 0.15.0                        | 2026-10-24   | 294,937            | Files, output globs and sha256 fingerprints with the platform and Node's version. But a script is a shell command in `package.json`, ordered by declared dependencies, not by files; no manual stage; its state is in `.wireit/`, not in a lock to commit. |
| jake 13.0.3                          | 2026-10-18   | 44,673,589         | `FileTask.isNeeded` compares modification times (`lib/task/file_task.js` lines 44 and 108); prerequisites are named, not found from files.                                                                                                                 |
| gulp 5.0.1                           | 2026-06-05   | 1,981,571          | Composes named tasks with `series` and `parallel`; no fingerprints.                                                                                                                                                                                        |
| turbo 2.11.14, lage 2.17.1, nx       | 2026-12      | 51.7M, 27k, —      | Run package scripts in the order of the package graph, and restore outputs from a cache.                                                                                                                                                                   |
| toposort, dag-map, @dagrejs/graphlib | 2022 to 2026 | 16.9M, 551k, 10.9M | A graph only: no files, no fingerprints, no lock. The sort is Kahn's algorithm, a few lines.                                                                                                                                                               |
| file-entry-cache 11.1.5              | 2026-08-04   | 218,809,092        | Remembers whether each file changed, for ESLint; no stages.                                                                                                                                                                                                |

## Documentation

**Recipes**

- [Delete the outputs of a removed stage](./docs/recipes/delete-the-outputs-of-a-removed-stage.md) (a design for review, not built).

**Decisions**

- [ADR 0001](./docs/adr/0001-one-public-package-runs-the-stages-and-keeps-their-lock-and-it-is-zukhruf-incremental.md): one public package runs the stages and keeps their lock, and it is @zukhruf/incremental.
- [ADR 0002](./docs/adr/0002-a-pipeline-checks-its-stages-in-its-constructor.md): a pipeline checks its stages in its constructor.
- [ADR 0003](./docs/adr/0003-the-order-of-the-stages-comes-from-their-files-only.md): the order of the stages comes from their files only.
- [ADR 0004](./docs/adr/0004-every-cycle-is-refused-and-a-manual-stage-runs-only-as-a-target.md): every cycle is refused, and a manual stage runs only as a target.
- [ADR 0005](./docs/adr/0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md): a stage is stale when a content fingerprint of what it used changed (superseded in part by ADR 0010; changed by ADR 0011 for packages).
- [ADR 0006](./docs/adr/0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md): the package prints nothing, and a run is a stream of events.
- [ADR 0007](./docs/adr/0007-one-run-at-a-time-holds-the-file-lock-of-the-lock.md): one run at a time holds the file lock of the lock.
- [ADR 0008](./docs/adr/0008-the-package-never-deletes-an-output.md): the package never deletes an output.
- [ADR 0009](./docs/adr/0009-the-lock-compares-its-snapshots-with-zukhruf-snapshot-differential.md): the lock compares its snapshots with @zukhruf/snapshot-differential.
- [ADR 0010](./docs/adr/0010-the-runtime-is-not-part-of-a-stages-fingerprint.md): the runtime is not part of a stage's fingerprint.
- [ADR 0011](./docs/adr/0011-a-package-is-fingerprinted-by-its-installed-bytes.md): a package is fingerprinted by its installed bytes, and the lock is format 2.
- [ADR 0012](./docs/adr/0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md): a stage gets its own fingerprint to key its partial progress.
- [ADR 0013](./docs/adr/0013-a-prune-deletes-the-outputs-of-undeclared-stages-only-when-the-host-asks.md): a prune deletes the outputs of undeclared stages, only when the host asks (proposed, not built; it would supersede ADR 0008 in part).
