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
    removalPolicy: 'delete',
    inputs: [{ glob: 'corpus/*.jsonl' }],
    outputs: ['runs/bm25.txt'],
    definition: { depth: 100 },
    code: [new URL('./systems/bm25.ts', import.meta.url)],
    run: ({ inputs, signal }) => rankWithBm25(inputs, 'runs/bm25.txt', signal),
  },
  {
    name: 'judge',
    trigger: 'manual',
    removalPolicy: 'retain', // the grades cost money
    inputs: ['runs/bm25.txt'],
    outputs: ['judgments'],
    definition: { pool: 20, model: 'claude-haiku-5-5', prompt: 'umbrela' },
    code: [new URL('./judge.ts', import.meta.url)],
    run: ({ signal }) => judgePairs('runs/bm25.txt', 'judgments', signal),
  },
  {
    name: 'score',
    trigger: 'automatic',
    removalPolicy: 'delete',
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

| Field           | What it is                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | Unique in the pipeline. A target names a stage by it.                                                                                                                                                                                                                                                                                                           |
| `trigger`       | `'automatic'`: runs when it is stale and selected. `'manual'`: runs only when it is a target ([ADR 0004](./docs/adr/0004-every-cycle-is-refused-and-a-manual-stage-runs-only-as-a-target.md)).                                                                                                                                                                  |
| `removalPolicy` | What a prune does with the outputs when no stage declares them any more: `'delete'` when they are free to make again, `'retain'` when they are not ([ADR 0013](./docs/adr/0013-a-prune-deletes-the-outputs-of-undeclared-stages-only-when-the-host-asks.md)). It is required, so a forgotten line cannot delete paid work. A change of it makes no stage stale. |
| `inputs`        | Paths and globs under the root. A path to a folder holds every file under it. A glob with no match is a valid, empty input.                                                                                                                                                                                                                                     |
| `outputs`       | Paths of files and folders under the root that the stage writes. Each must exist after the run.                                                                                                                                                                                                                                                                 |
| `definition`    | A JSON value of the settings that change the result beyond the files, such as a model name or a depth. It is hashed as canonical JSON (RFC 8785, with the npm package `canonicalize`).                                                                                                                                                                          |
| `code`          | The entry modules of the code that the stage runs, at least one. The package fingerprints their static import closure.                                                                                                                                                                                                                                          |
| `run`           | The work. It gets the input files that the package fingerprinted, a signal, and the stage's identity.                                                                                                                                                                                                                                                           |

- **A file that a stage reads with `fs` is an input.** Declare it, or a change of it changes nothing. Code is the modules of `code` and what they import.
- **Each name must be UTF-8.** The lock names a file by a string, which cannot hold other bytes. A file with such a name in an input, an output or an installed package, and a module that is on a path with one, also behind a link, ends `plan` and `run` with a `DiskNameError`. When a folder on the working path has such a name, the constructor of `Pipeline` refuses a `root` that is the outermost such folder or lies under it: a relative one, such as `.` or `..`, and one that the host resolved itself, such as `resolve('.')`. As a string, that root leads to another folder, the one with U+FFFD in place of the bytes, where a prune would delete files. Run in a folder whose path is UTF-8, or give an absolute root that does not lie under the refused folder. An absolute root that really is that other folder, or lies under it, is refused too, because its string is the same: run in a folder whose path is UTF-8 to use it. After a rename of such a folder, start the process again: Node keeps the old string of its working folder, and the constructor refuses that too. Two cases give no error. A glob does not enter a folder with such a name, so it misses the files there. A root that was decoded before the package got it, while the process runs outside that folder, leads to the other folder, also in a prune: a command-line argument that names such a folder, or a `resolve('.')` from before a `process.chdir`. The package gets only the string, so it cannot tell.
- **Settings that the code reads from elsewhere go in the definition.** A collection that a stage loads through its declaration, and not as a file, is in neither its inputs nor its code. Put its snapshot id in the definition.
- **A stage whose result depends on the runtime puts it in the definition.** Node's version, the platform and the architecture are not part of a stage's fingerprint, so a committed lock stays valid on another machine and after a Node upgrade, as in Nx, Turborepo, Bazel, DVC and Gradle. A stage whose output changes with them names the values it depends on, such as `definition: { model: 'bm25', node: process.versions.node.split('.')[0], platform: process.platform }`, and is stale when one of them changes, with the reason `definition`.
- **A stage that reads its own earlier outputs does not declare them as inputs.** A judge that adds to its judgments folder reads the files of its last runs. Those files are its outputs, so an edit or a deletion of one makes the stage stale through its output fingerprints (DVC calls such an output `persist`). Declared as an input, the folder would be a cycle of the stage with itself, and the constructor refuses it.

## Order the stages by their files

The order comes from the files only ([ADR 0003](./docs/adr/0003-the-order-of-the-stages-comes-from-their-files-only.md)). A stage that reads a path that another stage writes runs after that stage:

- An input and an output overlap when one path is the other, or one is inside the other. A folder output orders a reader of a file inside it.
- A glob input overlaps an output when the output is inside the glob's literal base (the leading folders with no pattern character), or is a folder that holds that base. Each path that the glob matches is inside its base, so the order needs no `path.matchesGlob`; an output that the glob or its `exclude` would skip still orders its reader, which errs on the safe side.
- Stages with no file between them keep the order of the list.

The constructor refuses a list that cannot be ordered, with every problem at once: a name used twice, a removal policy that is not `delete` or `retain` (a stage from code that was built without types), two stages that write one path, an output inside another output, a path that is absolute, goes outside the root through `..` or is the root itself (the lock's path too), a stage that reads its own output, and a cycle. Every cycle is refused, also one through a manual stage. DVC, doit, go-task, Gradle, Bazel, Nx, Turborepo and wireit refuse one; Make drops the edge with a warning ([ADR 0004](./docs/adr/0004-every-cycle-is-refused-and-a-manual-stage-runs-only-as-a-target.md)).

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

| Reason           | When                                                                                                                                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `never-run`      | The lock has no entry for the stage.                                                                                                                                                                                                                       |
| `definition`     | The canonical JSON of the definition has another sha256.                                                                                                                                                                                                   |
| `module`         | A module of the code closure that is not under `node_modules` is new, modified or deleted.                                                                                                                                                                 |
| `package`        | A package that the closure reaches, or a package that it depends on in the installed tree, is `new`, `deleted` or `modified` (other installed bytes, with both hashes and the version now).                                                                |
| `untracked-code` | The closure cannot be known: an `import()` of an expression, a code module that is not there, a specifier that does not resolve, a URL that is not a file, a module that Node runs as CommonJS, or a call that requires. The stage is stale at every call. |
| `input`          | An input file is new, modified or deleted.                                                                                                                                                                                                                 |
| `output`         | An output file is modified or deleted.                                                                                                                                                                                                                     |
| `upstream`       | A stage upstream will run. The run checks this stage again after it.                                                                                                                                                                                       |

The input fingerprints are taken before the stage runs, and the output fingerprints after it. An input edited during a run is thus stale at the next call.

## Run the stages

`run` takes the pipeline's file lock, then runs the plan one stage at a time, and gives an `EventStream<RunEvent>`: an object-mode `Readable` of Node whose `for await` types each event, so `event.type` narrows it. It goes wherever a `Readable` goes, and has Node's stream operators, such as `take()` and `find()`. In the callback of an operator an event is `any`, because the `Readable` of `@types/node` has no type parameter.

The stream reads one event ahead, so a stage runs while the host handles its `start`. How a host stops decides which stages start (eight stages, stopped at the first `done`, Node 26.15.0; a `keep-going` run stopped at the first `failed` gives the same in the first three rows and the last):

| The host stops with                                    | Stages that started |
| ------------------------------------------------------ | ------------------- |
| `break` in the `for await`                             | The first.          |
| `take(2)`: the `start` and the `done`                  | The first.          |
| `find()` of a `done`                                   | The first two.      |
| `filter()` of every `done`, then `take(1)`             | The first three.    |
| `filter()` of the first stage's `done`, then `take(1)` | All eight.          |

Only `break` and `take()` on the stream itself stop a run at once. An operator that buffers, such as `filter()`, `map()` or `find()`, reads more events before the host gets one, and can let every remaining stage start. A host that stops at an event uses `for await` with `break`, which is exact also after an `await` in the loop.

The file lock is free when a loop over the stream ends, so the host can call `run` or `prune` in the next statement. A `break` or a `throw` in the loop therefore waits for the work in flight: the stage that runs ends, and is recorded when it succeeded and the lock can be written, or the check of the next stage ends, and that stage does not start. A stage that fails then gives no error, and the next run starts it again. An error of the package itself comes out of the `break`: when the lock cannot be written after the stage, the stage has no record, and the next run starts it again. A `throw` in the loop keeps its own error. To leave sooner, abort the `signal` before the `break`: a stage that listens to it ends at once. A stage that ignores the signal, or that waits for something the host does after the loop, holds the `break` until it ends. `take()` on the stream itself waits too, when the host reads it to its end. Any other way out returns while the lock is still held. After `find()`, after a `break` in a loop over `filter()` or `take()`, and in place of `stream.destroy()`, call `await stream[Symbol.asyncDispose]()` in the next statement. That call tells what a `break` tells: an error of the package itself, and not a stage that failed or your own abort, whichever came first. So a host can also hold the run with `await using`. When the block throws too, also when a loop in it has already thrown that same error, JavaScript gives a `SuppressedError` whose `error` is the package's, such as a `PipelineBusyError`.

| Event    | Meaning                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------ |
| `skip`   | The stage is up to date.                                                                         |
| `start`  | The stage starts, with its reasons.                                                              |
| `done`   | The stage ended, wrote each output, and its entry is in the lock.                                |
| `cutoff` | An upstream stage ran but wrote the same bytes, so this stage stays up to date and does not run. |

- The status of each stage is computed again just before it, so an upstream stage that wrote the same bytes cuts the run off there (early cutoff).
- After each stage, the lock is written again with `atomicWrite` of `@zukhruf/fs`, as DVC writes `dvc.lock` after each stage.
- A stage that throws, or that does not write a declared output, ends the stream with `StageFailedError`. The lock keeps the stages before it. The failed stage keeps its old entry, and no stage after it runs. A host can ask the run to go on (see "Keep going past a failed stage").
- The `signal` stops the run before the next stage, and the running stage gets it. An abort ends the stream with the signal's reason, between two stages and during one, as Node's functions that take a signal end; the aborted stage writes no lock entry. A stage that throws while the signal is not aborted fails as `StageFailedError`, with its error as the `cause`.
- A manual stage that is not a target gives no event: it never runs, and `plan` shows it as `hold`.
- The lock is written after each stage that ran. A run in which every stage is skipped or cut off does not write it, unless the removal policy of a stage changed: the run records the policies before any stage.
- The file lock `<lock>.lock` is a SQLite file that stays beside the lock. The host keeps it out of git.
- A run never deletes an output, before or after a stage ([ADR 0008](./docs/adr/0008-the-package-never-deletes-an-output.md)). Only a prune does (see "Delete the outputs that no stage declares any more").
- A stage gets its `identity`. A stage with tracked code gets `{ kind: 'tracked', fingerprint }`: the sha256 of the canonical JSON of the definition, modules, packages and inputs that its lock entry records after the run, without the outputs. A stage that keeps partial progress, such as a journal of the queries it answered, keys it by this fingerprint, so a stage that failed reads its progress when it runs again, and a changed stage never reads the progress of an earlier one. A stage with untracked code gets `{ kind: 'untracked' }` and keeps no partial progress, as DVC keeps no run-cache for an `always_changed` stage ([ADR 0012](./docs/adr/0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md)).

## Keep going past a failed stage

A run stops at the first failed stage. A host whose other stages do not need that one asks for more with `failurePolicy: 'keep-going'`, as `make -k`, `bazel --keep_going` and `dvc repro --keep-going` do ([ADR 0014](./docs/adr/0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md), and a [recipe](./docs/recipes/keep-going-past-a-failed-stage.md)):

```ts
for await (const event of pipeline.run({ failurePolicy: 'keep-going' }))
  if (event.type === 'failed') console.error(event.stage, event.error.cause);
```

The run then does this for each selected stage, in run order:

| The stage                                            | `stop`, or no `failurePolicy`                | `keep-going`                                                                                        |
| ---------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| It fails                                             | The stream ends with its `StageFailedError`. | A `failed` event with that error.                                                                   |
| It has a failed stage upstream                       | No event.                                    | An `upstream-failed` event, and it does not start. `failed` names each failed stage upstream of it. |
| It comes later and reads nothing from the failed one | No event.                                    | It runs when it is stale.                                                                           |

- **A `keep-going` run with a failure ends with one `StagesFailedError`** after its last event, also when one stage failed. A stream that reaches its end with no error is a run with no failure.
- **The two events are in the type of a `keep-going` run only.** Its stream is an `EventStream<KeepGoingEvent>`, and that of any other run an `EventStream<RunEvent>`.
- **The lock records the stages that succeeded.** A failed or `upstream-failed` stage keeps its old entry. The next run starts a failed stage again, unless its files and what it uses equal that entry.
- **Only a stage that throws, or that does not write a declared output, is a failed stage.** One that finished is `done`, also when your program counts its result as incomplete. An abort, or an error of the package itself such as a code module that does not parse, ends the run at once.

## Delete the outputs that no stage declares any more

When the host removes a stage from its list, or a stage lists fewer outputs, the old files stay on the disk, and a glob input reads them beside the current ones. A run deletes nothing. The host calls `prune` when it wants them gone, as `npm prune` and Ninja's `cleandead` do ([ADR 0013](./docs/adr/0013-a-prune-deletes-the-outputs-of-undeclared-stages-only-when-the-host-asks.md)):

```ts
console.log(String(await pipeline.planPrune())); // lists, and writes nothing
for await (const event of pipeline.prune()) console.log(event);
```

A prune looks at each file that the lock records and that its stage no longer declares:

| The stage's policy | The file                                                       | What happens                       |
| ------------------ | -------------------------------------------------------------- | ---------------------------------- |
| `delete`           | Has the bytes that the lock records.                           | It is deleted.                     |
| `delete`           | Is outside the root through a symbolic link.                   | It stays: `outside`.               |
| `delete`           | Is an output, an input path or a module of a stage that stays. | It stays: `used`, `by` that stage. |
| `delete`           | Has other bytes: an edit, or a run that failed after it wrote. | It stays: `modified`.              |
| `retain`           | Any.                                                           | It stays, and so does the entry.   |

- **A file is `used` whatever name reaches it,** such as a folder that you renamed with a link from the old name, or a hard link. The prune follows each path that a stage uses, link by link, before it deletes the first file. A link to a folder that such a path goes through, such as `z` for the output `z/f`, is `used` too. In an output folder the prune also follows each link, at any depth, so the file that such a link leads to stays. A loop of links in the path of a use, a name there that is too long, a folder that the prune may not enter, or a disk that gives no inode numbers (`FileIdentityError`) ends the prune with an error, and it deletes nothing. So does a folder in an output, or behind a link in one, that may not be listed. A link in an output folder that cannot be followed ends nothing. A link whose text is not UTF-8 is followed as any other. Names that differ only in letter case count as one, also on a disk that tells them apart. So an old `o/X.txt` beside a declared `o/x.txt` stays as `used` at each prune: delete it by hand. A prune deletes nothing outside the real path of the root. Of a file that is itself a link inside the root, it deletes the link. A recorded link that leads to nothing, or that cannot be followed (a loop of links, a name that is too long, a folder that the prune may not enter), stays as `modified`, unless this prune deleted its target. So does a recorded link that leads to a folder, or to another thing that is no file, unless a stage that stays uses it or it leads out of the root. So does each recorded file in a folder that the prune may list and not enter, until you give the permission with `chmod`. So does each recorded file in a folder whose real path is not UTF-8, and each recorded link that leads into one: the lock cannot name a module there, so the prune cannot tell whether a stage imports it.
- **A prune decides every file before it deletes the first one,** as `git clean` does. So a file that it cannot read, or an error of the disk, ends it with each file still there. The first event comes once every file is decided. The prune then decides each file again just before the deletion, so it reads each one twice. An error that first appears after that, at the second look, ends the prune too, and then the files before it are gone; the stage it was at keeps its records. A deletion that the system refuses, such as one in a folder that the prune may not write, ends the prune too, and then the files before it are gone. That file and each one after it keep their names and records.
- **A file that changes during the prune stays.** The prune first renames a file to `.prune-<uuid>-<hash>` in its own folder, and deletes it only when it is still the file whose bytes it has just read. Otherwise the file gets its name back. A prune that is killed between the two leaves the renamed file, and the next prune lists it under that name and decides it by the table, as the file that it was. So it is deleted, unless it has other bytes by now, or a stage that stays uses it under its old or its new name: then it is listed at each prune until you delete it, or give it its name back. A held link whose target the killed prune had already deleted stays too, as `modified`: delete it by hand. No stage reads such a file as an input or an output.
- **The entry goes with the files.** The entry of an undeclared stage leaves the lock when each of its files is deleted, absent, or an output in another entry (a `forget` event). A stage whose entry went runs again when it is declared again. One whose entry stays is up to date when nothing it uses changed.
- **A target limits the prune.** `prune({ targets: ['score'] })` leaves each other stage as it is. A target with nothing to prune is an `UnknownTargetError` with the prunable stages.
- **You delete a retained output by hand.** Then name its stage in `targets`, and the prune drops the entry. A link that leads to nothing, or to a folder, is still there: delete it too, unless a declared stage goes through it. While the file is there, the entry goes only when another `retain` stage records the file: a `delete` stage that wrote the same file never frees it. A prune with no targets never does, because on a fresh clone the files can be absent.
- **A glob is no use of a file,** for a declared stage: a glob that reads old outputs is the defect that a prune removes. The files that an undeclared stage read stay as long as its entry does, also those that a glob matched.
- **A prune that stops is completed by the next one.** The files go before the records, and the lock is written after each stage. The `signal` ends the stream with its reason before the next file. A host can call `prune` again in the statement after its loop: the file lock is free when the loop ends, as for a run (see "Run the stages").
- **A `destroy()` of the stream stops a prune before the next file too,** with or without an error, also before the first event. The file lock is free when the stream emits `close`. A destroyed stream gives no more events, so the one step in flight ends without its event: a file whose deletion has begun is gone, or the entry of a stage whose last file is decided leaves the lock. Each other deleted file has its event, and the next prune completes the work. To get the event of that step too, stop with the `signal` and read the stream to its end.
- **A prune reads no event ahead.** A host that leaves the `for await` at a file has lost no file after it. An operator that buffers reads ahead, and so deletes ahead: `filter()` can delete every remaining file.
- **Give each lock one list of stages and its own output folder.** A prune takes the stages of another list on the same lock as undeclared. It does not see the stages of another lock over the same folder.
- **A file in no lock entry is invisible to a prune,** such as one that a stage writes and does not declare.

## Commit the lock file

The lock file is the record of what made each output: for each stage, the hash of its definition, the hash of each module, the hash of the installed bytes of each package, and the hash of each input and output file. A result traces back through the lock to the files and the code that made it, and to each earlier stage. This works only when the host commits the lock to git, as DVC users commit `dvc.lock`. A host that does not commit its outputs still has their hashes in the lock of each commit.

```json
{
  "version": 3,
  "stages": {
    "run:bm25": {
      "removalPolicy": "delete",
      "definition": "sha256:…",
      "modules": { "systems/bm25.ts": "sha256:…" },
      "packages": { "better-sqlite3": "sha256:…" },
      "inputs": { "corpus/docs.jsonl": "sha256:…" },
      "outputs": { "runs/bm25.txt": "sha256:…" },
      "formerOutputs": {}
    }
  }
}
```

- The stage names and the keys of `modules`, `packages`, `inputs`, `outputs` and `formerOutputs` are sorted, and each entry has its fields in the order above, as JSON indented by two spaces with a newline at the end. A run that changed nothing writes the same bytes, so git shows no diff.
- `modules`, `packages`, `inputs` and `outputs` are four snapshots of `@zukhruf/snapshot-differential`. Their keys are plain paths and package names, as in `dvc.lock`, so a git diff of the lock reads plainly; at the boundary each becomes the differential's key, the JSON array of the primary key values ([ADR 0009](./docs/adr/0009-the-lock-compares-its-snapshots-with-zukhruf-snapshot-differential.md)).
- `removalPolicy` and `formerOutputs` are for a prune, and make no stage stale. `formerOutputs` holds each file that an earlier run of the stage wrote, that its last run no longer lists, and that was still on the disk, also as a link that leads to nothing or to a folder, or under the name that a killed prune gave it. A file in a folder that the run could not read is in it too.
- A stage that the list no longer declares keeps its entry until a prune drops it. DVC does the same: `dump_stages` updates the stages it is given and drops none ([`dvc/dvcfile.py` lines 427-453](https://github.com/iterative/dvc/blob/3.67.1/dvc/dvcfile.py#L427-L453), DVC 3.67.1), and `dvc remove` drops one.
- The lock's path is an input of the `Pipeline`, under its root. Its file lock is `<lock>.lock` beside it.
- The lock is format 3. A lock of any other format is a `LockFileError` in `plan`, `run`, `planPrune` and `prune`: no stage runs, and the lock stays as it is. The package migrates none, so a person converts a lock once, or deletes it, and every stage runs again, the paid ones too.

**Convert a lock of format 2** (the message says `is of format 2, and this version of the package reads only format 3`). Edit it by hand:

1. Add `"removalPolicy"` to each entry, with the policy that its stage declares.
2. Add an empty `"formerOutputs": {}` to each entry.
3. Set `"version"` to 3.
4. Call `plan` before any `run`, and read which stages are stale.

**Convert a lock of format 1** (the message says `is of format 1`). It records each package by its version, and format 3 needs the hash of the installed bytes, so an edit alone makes each stage that uses a package stale. Let 0.8.754, which reads format 1 and writes format 2, convert it first. When the entries record `@zukhruf/incremental` itself, as those of a host whose stages import it do, this saves no run, because the new version of the package makes those stages stale: edit the lock from format 1 to format 3 directly. Otherwise:

1. Install `@zukhruf/incremental@0.8.754`, with the packages at the versions that the lock records.
2. Run the pipeline once with its whole list of stages and a signal that is already aborted: `pipeline.run({ signal: AbortSignal.abort() })`. It writes the lock in format 2, runs no stage, and ends with an `AbortError`. That release drops the entry of a stage that is not in the list.
3. Install the new version, and convert the lock from format 2 as above. A package that was not at its recorded version still has the version in place of a hash, and its stages run again.

## How the package knows the code of a stage

- **Own code by content.** The package resolves the static imports of each entry module, with the export conditions of the running process, as the process resolves them. A module whose real path has no `node_modules` segment is own code, and its sha256 is in the lock. A workspace package behind a symlink is own code too, because its version does not change when its source does.
- **Packages by their installed bytes.** A module under `node_modules` is a package: its name and version come from its `package.json`, and the walk of the source stops there. The package then walks the installed tree from that package, through each `dependencies` and `peerDependencies` entry resolved from its folder (one that is not installed is left out), and records every package it reaches by the hash of its installed bytes, so a change of a nested package is seen, and a release that bumps a version but ships the same files is not ([ADR 0011](./docs/adr/0011-a-package-is-fingerprinted-by-its-installed-bytes.md)). Gradle hashes the jars of a runtime classpath in the same way.
- **The hash of a package** is the sha256 of the JSON list of its files, sorted by their POSIX path in the package's folder, each as `[path, "sha256:…"]`. Every file counts, also data, a native addon or a README, since a package can read any of them. A file of up to 64 MiB is read whole, a larger one streamed. A `node_modules` folder inside the package is left out: each package in it that the code reaches is recorded under its own name. A symbolic link is recorded by its text, `link:<target>`, or by the bytes of a text that is not UTF-8, `link-bytes:<hex>`, and not followed. The `package.json` is hashed as canonical JSON (RFC 8785) without `version`, `dependencies`, `devDependencies`, `optionalDependencies` and `peerDependencies`: a release rewrites them, and their ranges do not decide what runs. The installed tree does: each installed dependency and peer dependency is hashed on its own, a development dependency never runs, and an optional dependency is not walked (see "Not the runtime"). Each package is hashed once in a plan or a run, for every stage that reaches it. The version stays in each `package` reason for people.
- **Not the runtime.** Node's version, the platform and the architecture are left out, so a lock committed on one machine is valid on another. A stage that depends on them puts them in its definition (see "Declare a stage", [ADR 0010](./docs/adr/0010-the-runtime-is-not-part-of-a-stages-fingerprint.md)). Two limits follow from hashing installed bytes. The `optionalDependencies` are not walked: they are mostly native bindings named for a platform (`@oxc-parser/binding-linux-x64-gnu`), which would give a lock a key for each machine, so a change of an optional native binding is not seen. And bytes that a package writes into its own folder count: an install script that builds or downloads a platform binary, or a model cache such as the `.cache` folder of `@huggingface/transformers`, makes the stages that reach the package stale on another machine, or after their own run. No current host reaches such a package.
- **What cannot be known is stale.** An `import()` of an expression, a code module that is not there, a specifier that does not resolve or a non-file URL makes the stage stale at every call, with the reason `untracked-code`. So does an own module that Node runs as CommonJS (`why: 'commonjs'`), and a call of `require`, of `createRequire` or of a member named `require` in an ES module (`why: 'require'`, with the call's text): the package follows ESM loads only. A module is CommonJS by Node's rule: a `.cjs` or `.cts` file, or another file whose nearest `package.json` says `"type": "commonjs"`, or has no `"type"` and the file has no `import` or `export` (Node's syntax detection). Gradle turns off caching for code that it cannot identify, and wireit runs a script that is not fully tracked at every call.

- **Several installed copies of one package** are one key with the hashes sorted and joined by `, `, such as `"semver": "sha256:…, sha256:…"`, so the lock keeps one key per name; a reason joins their versions in the same way, such as `6.3.1, 7.7.2`.
- **A module outside the root**, such as a workspace package beside it, has a path with `..` from the root, such as `../../packages/retrieval/src/index.ts`.

The package resolves with `oxc-resolver`, and reads the imports of a module with `oxc-parser` ([ADR 0005](./docs/adr/0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md), "Changed"). It gives the resolver the conditions that the process resolves an `import` with, which Node gives only to a resolve hook: the package registers a sync hook with `module.registerHooks` for one `import.meta.resolve('node:path')`, reads `context.conditions` (Node's own `node`, `import`, `module-sync` and `node-addons`, then each `--conditions` of the flags and of `NODE_OPTIONS`) and removes the hook. A relative specifier needs its extension, and the legacy `main` of a package with no `exports` looks up index files, as Node's ESM loader does. An `import type` or `export type` is erased by Node, so it is not followed. Node cannot resolve another module's imports in-process: `import.meta.resolve(specifier, parent)` ignores `parent` without a flag.

## Errors

An **operational** error is one that a person can fix without a change of the program. `report` of [@zukhruf/errors](../errors/README.md) gives a host its message, and the stack text of any other error.

| Error                  | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `InvalidPipelineError` | The constructor got a list that cannot be ordered: a name used twice, a removal policy that is not one of the two, two writers of one path, nested outputs, a path outside the root, a cycle. `problems` lists each one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `UnknownTargetError`   | A target names no stage, or in a prune no prunable one. `known` lists the names it can take. A command line answers it as a usage error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `StageFailedError`     | A stage threw, or did not write a declared output. `stage` names it. `cause` is the stage's own error, or a `MissingOutputError`. The cause decides: `report` finds the error operational when its cause is. It ends a run, or comes in a `failed` event of a `keep-going` run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `StagesFailedError`    | The end of a `keep-going` run in which a stage failed. It extends `AggregateError`: `errors` holds the `StageFailedError` of each failed stage, in run order, and the message is the count, such as `2 stages failed`. The members decide: `report` finds it operational when each cause is, and then prints a line for each stage.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `MissingOutputError`   | The `cause` of a `StageFailedError`: `path` is the declared output that is not there after the run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `LockFileError`        | The lock file is not JSON, is of another format than 3, or is not of this package's shape, such as a recorded output outside the root. A person converts a lock of another format (see "Commit the lock file"), restores a broken one from version control, or deletes it, and every stage runs again. `path` names it. Operational: the message ends with the remedy.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PipelineBusyError`    | Another run or prune holds the pipeline's file lock. `lock` names the file. Operational: `Another run or prune holds the file lock <path>: wait until it ends, then run again`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `DiskNameError`        | A plan or a run: the path of an input, an output, a module or a file of an installed package is not UTF-8, so the lock cannot name it. `shown` is the path for people, with U+FFFD in place of the bytes that are not UTF-8: do not open it, as it can name another file. Also a prune, in place of a `FileIdentityError`: a use goes through such a name on a disk that gives no inode number. Nothing was deleted. There a new name alone does not help: the next prune then ends with the `FileIdentityError`, whose remedy counts. Also the constructor: the root is at or under a folder on the working path whose name is not UTF-8, and `shown` is the outermost such folder, or the old working path when a folder on it was renamed. Operational: the message ends with the remedy. |
| `FileIdentityError`    | A prune: the file system gives no device or inode number for `path`, so the prune cannot tell which files are in use. Nothing was deleted, unless the number was first missing at the second look: then the files before `path` are gone. Operational: the message ends with the remedy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## What the package does not do

- **It restores no output from a cache.** Outputs stay in the working tree, and a stale stage runs. Bazel's content-addressed store, DVC's run cache, Nx and Turborepo restore outputs; this package does not.
- **It runs no shell commands.** A stage is an in-process function, as a python-action of doit is. A host that needs a command closes a function over it.
- **It does not watch files.** Each call plans from the disk and the lock.
- **It does not compare modification times.** A checkout or a copy changes them. It compares sha256 fingerprints of the content.
- **A run never deletes an output** ([ADR 0008](./docs/adr/0008-the-package-never-deletes-an-output.md)). Only `prune` does, and only the host calls it.
- **It runs one stage at a time.** Parallel stages, as Make's `-j`, wait for a need.
- **It takes no glob as an output.** Two output globs cannot be checked for overlap by their paths. Outputs are files and folders, as in DVC, Gradle, Bazel and MSBuild.
- **It has no order by name.** No `dependsOn`: a stage that must run after another without a file between them is not a relation of this package ([ADR 0003](./docs/adr/0003-the-order-of-the-stages-comes-from-their-files-only.md)).

## Who uses it

| Consumer                                                                                                                       | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Record |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| capricious `@capricious/stages` (was `@capricious/cli` until capricious 3191bc0, and retrieval-eval `packages/retrieval-eval`) | Since 0.8.427 (retrieval-eval 0b0c8eb); in capricious since b2e6d2c (2026-12-13). `Stages.from` gives the stages of the evaluations and comparisons of a folder (`packages/stages/src/stages.ts`). Each method of the `Root` that `openRoot` gives builds one `Pipeline` with the lock `<root>/capricious.lock.json` (`buildPipeline`, `packages/stages/src/root.ts`). `Root.plan` and `Root.graph` return the plan and the graph, and the bin of `@capricious/cli` prints them. `run`, `judge`, `judge-check`, `score`, `compare` and `report` run targets. `Root.run` and `Root.reproduce` run with `failurePolicy: 'keep-going'` since capricious 14a43ec, and `Root.confirm` and `Root.diff` stop at the first failed stage ([ADR 0014](./docs/adr/0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md)). `Root.prune` calls `planPrune`, then `prune` with the stages to delete as `targets` when there are any, for `capricious prune`; `Root.planPrune` only plans, for its `--dry-run` (since capricious 06f4a2d). SciFact runs on it (retrieval-eval 2ccc09e), and agent-backlog too: retrieval-eval `apps/scifact` and `apps/agent-backlog` run the bin `capricious` (retrieval-eval feca721). Its run stage reads `StageContext.identity` to key its resume journal, and keeps none when the identity is `untracked` (capricious b9cf457, [ADR 0012](./docs/adr/0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md)). | #7756  |

The stages of `@capricious/stages` (one per split of a collection since capricious ADR 0006, 2026-12-15), with no fill stage (retrieval-eval 69d6304: the judge's hole search and the score compute the filled qrels in memory from the answer key, every judgments file and the collection's grade scale, retrieval-eval 51dfc87). In a definition, `collection` is `{ snapshot, layout, columns? }` of the split, and a key with `?` is there only when the root declares it:

| Stage                                         | Trigger   | `removalPolicy` | Inputs                                                                                                                                                        | Outputs                                                                                                                                                                                                                          | Definition                                                                                                                                                                                        | Code                                                                                                                                       |
| --------------------------------------------- | --------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `run:<collection>@<split>/<system>`, one each | automatic | `'retain'`      | none; the collection is in the definition                                                                                                                     | `runs/<collection>/<split>/<system>.txt` and its speed record `runs/<collection>/<split>/<system>.json`                                                                                                                          | `{ depth, ignoreIdenticalIds, collection }`                                                                                                                                                       | the stages module, the module that each worker runs (`OnWorkers.modules` of `@capricious/run`, `serve.ts`), the system's, the collection's |
| `judge:<collection>@<split>/<judge>`          | manual    | `'retain'`      | the run files of every evaluation of that collection and judge; it reads its earlier judgments files as its outputs                                           | the folder `judgments/<collection>/<split>/<judge>`                                                                                                                                                                              | `{ pool, routes, sampling, prompt, collection, judgeLayout?, judgeColumns? }`                                                                                                                     | the stages module, the judge's, the collection's                                                                                           |
| `score:<evaluation>@<split>`                  | automatic | `'delete'`      | the run files, and with a judge `{ glob: 'judgments/<collection>/<split>/<judge>/*.json', exclude: ['judgments/<collection>/<split>/<judge>/*.batch.json'] }` | `scores/<evaluation>/<split>/<system>.txt` and its coverage `scores/<evaluation>/<split>/unjudged/<system>.txt` each; for each declared slice, the same files and `counts.json` in `scores/<evaluation>/<split>/slices/<slice>/` | `{ measures, pool, slices?, scale?, ignoreIdenticalIds, collection, judgeLayout?, judgeColumns? }`, with `depth` in place of `pool` when there is no judge; `slices` holds each slice as declared | the stages module, the evaluation's                                                                                                        |
| `judge-check:<collection>@<split>/<judge>`    | manual    | `'retain'`      | none; its pairs are the pairs that the collection's qrels grade                                                                                               | the folder `judge-checks/<collection>/<split>/<judge>`: the pairs that people graded                                                                                                                                             | `{ routes, sampling, prompt, collection, judgeLayout?, judgeColumns? }`                                                                                                                           | the stages module, the judge's, the collection's                                                                                           |
| `agreement:<collection>@<split>/<judge>`      | automatic | `'delete'`      | the judge-check folder's `*.json` less `*.batch.json`, and the run files when 5 or more systems pool it                                                       | `agreements/<collection>/<split>/<judge>.json`: kappa, alpha and tau of the judge against people, and for each declared slice how many of the checked pairs inside it, outside it and unknown the judge graded as people did     | `{ routes, sampling, prompt, collection, judgeLayout?, judgeColumns?, scale, systems, slices?, measures }`; `slices` holds each slice as declared                                                 | the stages module, the judge's, the collection's, and the evaluations' when 5 or more systems pool it                                      |
| `check:<check>`                               | automatic | `'delete'`      | the judge-check folders of its parts, their `*.json` less `*.batch.json`                                                                                      | `checks/<check>.json`: each part's count of wrong answers against its pass mark, and the verdict                                                                                                                                 | `{ routes, sampling, prompt, collection, parts }`, with a list in `collection`, one for each part                                                                                                 | the stages module, the judge's, each part's collection                                                                                     |
| `compare:<comparison>`                        | automatic | `'delete'`      | the scores files and coverage files of the comparison's systems, and for each declared slice its `counts.json` and the scores files of those systems          | `verdicts/<comparison>.json`                                                                                                                                                                                                     | `{ design, test, past, higherIsBetter, pool, slices? }`, with `depth` in place of `pool` when there is no judge; `slices` holds the names of the slices                                           | the stages module                                                                                                                          |
| `report:<comparison>`                         | automatic | `'delete'`      | the scores files, run files and speed records of the comparison's systems, and its verdicts file                                                              | `reports/<comparison>.html`                                                                                                                                                                                                      | `{ past, speeds, higherIsBetter }`; the verdicts file holds the design                                                                                                                            | the stages module                                                                                                                          |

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
| Removal policy    | AWS CDK `RemovalPolicy`; CloudFormation `DeletionPolicy`; Kubernetes reclaim policies                                                                     |
| Prune             | `npm prune`; `tar_prune()` of targets; Ninja `-t cleandead`; `dvc remove --outs`                                                                          |
| Run events        | `run()` of `node:test` gives a `TestsStream`                                                                                                              |
| Failure policy    | `make -k`; `bazel --keep_going`; `dvc repro --keep-going`; Nx's `--nxBail`; Turborepo's `--continue`                                                      |
| Upstream-failed   | Airflow's `upstream_failed`; Nx's status `skipped`                                                                                                        |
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

/** What happens to a stage's outputs when they are no longer declared. */
type RemovalPolicy = 'delete' | 'retain';

type StageFields = {
  readonly name: string; // unique in the pipeline
  readonly removalPolicy: RemovalPolicy;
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

/** One item of the stream that a `keep-going` run gives. */
type KeepGoingEvent =
  | RunEvent
  | {
      readonly type: 'failed';
      readonly stage: string;
      readonly error: StageFailedError;
    }
  /** The stage did not start: `failed` names each failed stage upstream of it, in run order. */
  | {
      readonly type: 'upstream-failed';
      readonly stage: string;
      readonly failed: readonly [string, ...string[]];
    };

/** What a run does after a stage failed. `stop` starts no other stage. `keep-going` runs each stage that has no failed stage upstream. */
type FailurePolicy = 'stop' | 'keep-going';

/** What a run takes under each failure policy. */
type RunOptions = Selection & { readonly signal?: AbortSignal };

/** Targets by name. No targets: every automatic stage. */
type Selection = {
  readonly targets?: readonly [string, ...string[]];
};

/** Prunable stages by name. No targets: every prunable stage. */
type PruneSelection = {
  readonly targets?: readonly [string, ...string[]];
};

/**
 * One recorded file that is on the disk and that its stage no longer declares.
 * When an earlier prune was killed or failed while it held the file, `path` is
 * the name that this prune gave it, `.prune-…` in the same folder. Such a file
 * is decided as the one that it was, and is listed also when it is declared.
 */
type PruneFile =
  | { readonly action: 'delete'; readonly path: RelativePath }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      /** The lock has no record of its bytes: an edit, a run that failed after it wrote, or a link that leads to nothing, to a folder, or cannot be followed. Or its folder may not be entered, or has a name that is not UTF-8. */
      readonly why: 'modified';
    }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      /** A symbolic link puts it outside the root. */
      readonly why: 'outside';
    }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      readonly why: 'used';
      /** The first stage by name that uses the file. */
      readonly by: string;
    };

/** One prunable stage. */
type PruneStep = {
  readonly stage: string;
  /** Whether the stage's entry leaves the lock. That of a declared stage stays. */
  readonly entry: 'forget' | 'keep';
} & (
  | { readonly policy: 'delete'; readonly files: readonly PruneFile[] }
  | {
      readonly policy: 'retain';
      /** The files on the disk, which stay. */
      readonly retained: readonly RelativePath[];
    }
);

/** One item of the stream that a prune gives. */
type PruneEvent =
  /** A file was deleted, or left with its reason. */
  | { readonly type: 'file'; readonly stage: string; readonly file: PruneFile }
  /** The policy is `retain` and the stage has files on the disk: they stay. */
  | { readonly type: 'retain'; readonly stage: string }
  /** The stage's entry left the lock. */
  | { readonly type: 'forget'; readonly stage: string };

class PrunePlan {
  readonly steps: readonly PruneStep[]; // by stage name
  toJSON(): { readonly steps: readonly PruneStep[] };
  toString(): string; // one line for each file, and one for each entry that goes
}

/** An object-mode Readable of Node whose iteration types each event, and ends when the stream has closed. */
interface EventStream<Event> extends Readable {
  [Symbol.asyncIterator](): NodeJS.AsyncIterator<Event>;
}

class Pipeline {
  /**
   * Checks the list and builds the graph. Opens no file and writes nothing.
   * Throws InvalidPipelineError, or DiskNameError for a root at or under a folder
   * on the working path whose name is not UTF-8.
   */
  constructor(options: {
    readonly root: string; // the folder that every path is relative to; a relative root starts at the working folder
    readonly lock: RelativePath; // the lock file; its file lock is `<lock>.lock`
    readonly stages: readonly Stage[];
  });

  graph(): StageGraph; // no I/O
  plan(selection?: Selection): Promise<Plan>; // reads, never writes
  run(
    options?: RunOptions & { readonly failurePolicy?: 'stop' },
  ): EventStream<RunEvent>;
  run(
    options: RunOptions & { readonly failurePolicy: FailurePolicy },
  ): EventStream<KeepGoingEvent>;
  planPrune(selection?: PruneSelection): Promise<PrunePlan>; // reads, never writes
  prune(
    selection?: PruneSelection & { readonly signal?: AbortSignal },
  ): EventStream<PruneEvent>;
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
class StagesFailedError extends AggregateError {
  errors: [StageFailedError, ...StageFailedError[]]; // in run order
}
class MissingOutputError extends Error {
  readonly path: RelativePath;
}
class LockFileError extends Error {
  readonly name: 'LockFileError'; // operational
  readonly path: string;
}
class PipelineBusyError extends Error {
  readonly name: 'PipelineBusyError'; // operational
  readonly lock: string;
}
class DiskNameError extends Error {
  readonly name: 'DiskNameError'; // operational
  readonly shown: string; // the path, with U+FFFD for the bytes that are not UTF-8
}
class FileIdentityError extends Error {
  readonly name: 'FileIdentityError'; // operational
  readonly path: string;
}
```

## What a call does underneath

| Call                   | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new Pipeline({...})`  | Normalizes each path to POSIX under the root. Builds an edge from each writer to each reader whose input overlaps its output, also from a manual stage. Sorts the stages with Kahn's algorithm, ties in list order. Throws `InvalidPipelineError` with every problem at once. When the root is at or under a folder on the working path with U+FFFD in its name, asks the system for the bytes of the working path, and throws `DiskNameError` when they give that root a name that is not UTF-8. No other I/O.                                                                    |
| `graph()`              | Gives the nodes and edges that the constructor built.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `plan(selection)`      | Checks the targets. Selects the targets and the automatic stages upstream of them. Reads the lock. For each stage in order, compares the lock entry with the definition, the code closure, the inputs and the outputs, and collects every reason. A stage downstream of one that will run gets `upstream`. Writes nothing.                                                                                                                                                                                                                                                         |
| `run(options)`         | `FileLock.tryLock()` of `@zukhruf/fs` on `<lock>.lock`, else `PipelineBusyError`. For each selected stage in order: computes the status again; up to date gives `skip`, or `cutoff` when an upstream stage ran in this call; stale fingerprints the code and the inputs, calls `run`, checks each output, fingerprints the outputs, then writes the lock with `atomicWrite`. A throw or a missing output ends the stream with `StageFailedError`; under `keep-going` it gives `failed`, each stage below it gives `upstream-failed`, and the stream ends with `StagesFailedError`. |
| `planPrune(selection)` | Reads the lock. Lists the folder of each recorded file, for what a killed prune left. Finds the prunable stages, checks the targets against them, and decides each recorded file from the disk, by its real path. Writes nothing.                                                                                                                                                                                                                                                                                                                                                  |
| `prune(selection)`     | Takes the file lock as `run` does. Decides every file with the code of `planPrune` and deletes none, so an error there leaves each file. Then, for each prunable stage by name: decides each file again, takes it with a rename and deletes it when its fate is `delete` and it is still the file that was read, then drops the records that are safe to forget and writes the lock with `atomicWrite`.                                                                                                                                                                            |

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

- [Delete the outputs of a removed stage](./docs/recipes/delete-the-outputs-of-a-removed-stage.md).
- [Keep going past a failed stage](./docs/recipes/keep-going-past-a-failed-stage.md).

**Decisions**

- [ADR 0001](./docs/adr/0001-one-public-package-runs-the-stages-and-keeps-their-lock-and-it-is-zukhruf-incremental.md): one public package runs the stages and keeps their lock, and it is @zukhruf/incremental.
- [ADR 0002](./docs/adr/0002-a-pipeline-checks-its-stages-in-its-constructor.md): a pipeline checks its stages in its constructor.
- [ADR 0003](./docs/adr/0003-the-order-of-the-stages-comes-from-their-files-only.md): the order of the stages comes from their files only.
- [ADR 0004](./docs/adr/0004-every-cycle-is-refused-and-a-manual-stage-runs-only-as-a-target.md): every cycle is refused, and a manual stage runs only as a target.
- [ADR 0005](./docs/adr/0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md): a stage is stale when a content fingerprint of what it used changed (superseded in part by ADR 0010; changed by ADR 0011 for packages).
- [ADR 0006](./docs/adr/0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md): the package prints nothing, and a run is a stream of events.
- [ADR 0007](./docs/adr/0007-one-run-at-a-time-holds-the-file-lock-of-the-lock.md): one run at a time holds the file lock of the lock.
- [ADR 0008](./docs/adr/0008-the-package-never-deletes-an-output.md): the package never deletes an output (superseded in part by ADR 0013).
- [ADR 0009](./docs/adr/0009-the-lock-compares-its-snapshots-with-zukhruf-snapshot-differential.md): the lock compares its snapshots with @zukhruf/snapshot-differential.
- [ADR 0010](./docs/adr/0010-the-runtime-is-not-part-of-a-stages-fingerprint.md): the runtime is not part of a stage's fingerprint.
- [ADR 0011](./docs/adr/0011-a-package-is-fingerprinted-by-its-installed-bytes.md): a package is fingerprinted by its installed bytes, and the lock is format 2 (format 3 since ADR 0013).
- [ADR 0012](./docs/adr/0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md): a stage gets its own fingerprint to key its partial progress.
- [ADR 0013](./docs/adr/0013-a-prune-deletes-the-outputs-of-undeclared-stages-only-when-the-host-asks.md): a prune deletes the outputs of undeclared stages, only when the host asks.
- [ADR 0014](./docs/adr/0014-a-run-keeps-going-past-a-failed-stage-only-when-the-host-asks.md): a run keeps going past a failed stage, only when the host asks.
