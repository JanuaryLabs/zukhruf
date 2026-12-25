# A prune deletes the outputs of undeclared stages, only when the host asks

Changed 2026-12-25 (#10206): a named pipe or a unix socket at a recorded path counts as absent, and a prune opens a pipe without waiting for a writer (point 13). When the open is refused, the kind decides, not the error code: anything that is no regular file, such as a socket, a device or a folder that the process may not read, counts as absent, while a regular file ends the call with the error of the open and keeps its record. Before, `planPrune` and `prune` waited until a program wrote to the pipe, and `prune` held the file lock; at a socket, both failed. The rename before the deletion has a test in the suite. Consequences names two more cases of a held file that stays, and a file under a write lease.

Changed 2026-12-24 (#10035, after a review of the build, before the first release):

- **Paths are compared as the disk resolves them** (points 9 and 13). A file that a symbolic link puts outside the root stays, with `why: 'outside'`, and a file that a staying stage uses is found under any name. Before, a prune compared the recorded text, and deleted through a link a file outside the root, and a declared, retained output.
- **A prune takes the file before it decides that it may delete it** (point 13). Before, it checked the path and then deleted by path, so a folder that became a link in between could cost a file outside the root.
- **A recorded link whose target is gone is still a file on the disk** (point 9). Before, it counted as absent, and lost its record while the link stayed.
- **`retain` wins while any retained entry records the file** (points 10 and 11). Before, naming a `retain` stage dropped its entry when a `delete` stage also recorded the file, and a later prune deleted the file.
- **A file that a staying stage runs as code is in use** (point 9).
- **The constructor refuses a stage whose `removalPolicy` is not one of the two** (point 2), and the refusal of a lock of another format says what to do next (point 15).

Status: Accepted 2026-12-24 (backlog #10035).

Decision-makers: Ezz, on 2026-12-24, on how the outputs of removed stages go (asked on capricious #9178): "learn from leaders", which #10035 reads as "on request only"; the implementer session of #10035, on the rest, from the leaders below; Ezz, on 2026-12-24, on whether to build the design: "Build it".

The [recipe](../recipes/delete-the-outputs-of-a-removed-stage.md) shows the decision as a caller writes it. The next paragraphs describe the package before it, where each write of the lock dropped the entry of an undeclared stage.

A host changes its list of stages, and files that no stage makes any more stay on the disk ([ADR 0008](./0008-the-package-never-deletes-an-output.md)). It happens in two ways, and in both the lock loses the only record of the files:

- **The host removes a stage.** The next write of the lock drops the stage's entry (`#entries` in `src/pipeline.ts`).
- **A stage that is still declared lists fewer outputs.** Its next run replaces its entry (`#events` in `src/pipeline.ts`). This is the case of capricious: its score stage is one stage for each evaluation and split, with two files for each system (`packages/stages/src/stages.ts`), so an evaluation that drops a system undeclares no score stage.

A glob input then reads old outputs beside current ones. Only this package knows which files a stage wrote, so a host cannot close the gap without reading the lock itself.

Four words are new:

- An **undeclared stage** has an entry in the lock and is not in the pipeline's list.
- A **former output** is a file that a stage wrote in an earlier run and that its last run no longer lists as an output. The term is ours: no leader names it.
- A **removal policy** says what happens to a stage's outputs when they are no longer declared. The term is that of the AWS CDK, whose policy "controls what happens to the resource if it stops being managed by CloudFormation". The value `delete` is CloudFormation's; the CDK calls it `DESTROY`.
- To **prune** is to delete what the lock records and no stage declares, as `npm prune` and `tar_prune` use the word.

## Decision

1. **A run never deletes an output.** ADR 0008 stays true for `run` and `plan`. `Pipeline.prune` is the one call that deletes, and only the host calls it.
2. **Each stage declares `removalPolicy: 'delete' | 'retain'`.** It is required, as `trigger` is, so a forgotten line cannot delete paid work. It belongs to the stage and not to each output, because one run makes all outputs of a stage, so they cost the same to make again. The type requires it, and the constructor checks it too: a stage from code that was built without types would write a lock that cannot be read back, so it is an `InvalidPipelineError` before any I/O.
3. **The lock records the policy.** The declaration is gone when a prune needs it. A run writes the policy of each declared stage that has an entry, also of a stage it does not select, before the first stage runs and only when one differs. A changed policy is not a reason to be stale: it changes no output. A prune takes the policy of a declared stage from its declaration, and that of an undeclared stage from the lock.
4. **A run keeps the entries of undeclared stages.** Only a prune removes one. A stage that is declared again finds its entry, and is up to date when nothing it uses changed.
5. **The lock records former outputs.** Each entry has `formerOutputs`, a path to sha256 as `outputs` is. When a stage has run, its new entry takes over each file of the old `outputs` and `formerOutputs` that the new `outputs` lacks and that is still on the disk, with its recorded sha256. `{}` means none. `formerOutputs` is not compared, so it makes no stage stale, and it is not part of the stage's `identity` ([ADR 0012](./0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md)), which hashes the definition, modules, packages and inputs only.
6. **A prune looks at the recorded files that their stage no longer declares.** For an undeclared stage, these are all files of `outputs` and `formerOutputs`. For a declared stage, they are the same files less those that one of its declared outputs is or holds. So a prune finds a dropped output before the next run of the stage as well as after it.
7. **`planPrune` lists, `prune` deletes.** `planPrune` reads and writes nothing. `prune` takes the file lock of `run` ([ADR 0007](./0007-one-run-at-a-time-holds-the-file-lock-of-the-lock.md)), decides again from the disk, and gives a stream of events ([ADR 0006](./0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md)). The stream reads no event ahead, so a host that stops its `for await` at a file has lost no file after it. One function decides for both, so the list and the deletion differ only when the disk or the lock changed between the two calls.
8. **A `PruneSelection` names the stages to prune.** A stage is prunable when it is undeclared, or when it is declared and the lock records a file that it no longer declares. No targets is every prunable stage. A target that is not prunable is an `UnknownTargetError`: `known` lists the prunable stages, and the message says so. It is not `Selection`, whose names are declared stages and whose default is the automatic ones.
9. **The disk decides the fate of each file of a `delete` stage.** The first row that fits applies:

   | The file on the disk                          | Fate                                            |
   | --------------------------------------------- | ----------------------------------------------- |
   | It is not there                               | Nothing to do, and it is not listed.            |
   | It is outside the root (point 13)             | It stays (`why: 'outside'`).                    |
   | It is in use                                  | It stays (`why: 'used'`, `by` names the stage). |
   | Its bytes are those of no record being pruned | It stays (`why: 'modified'`).                   |
   | Its bytes are those of a record being pruned  | It is deleted.                                  |

   A symbolic link has the bytes of the file that it leads to. When this prune has deleted that file, they are the bytes that it had, so the link goes too, as `planPrune` lists it. The bytes of any other link that leads to nothing cannot be read, so it stays as `modified`.

   A record is being pruned when its stage is selected and has the policy `delete`. A file is in use when one of these is true:

   - a declared stage has it as an output, inside an output folder, as an input path, or as an entry module of its `code`;
   - a declared stage has it in its entry, in `modules`, also when the prune selects the stage for a dropped output;
   - an undeclared stage that is not being pruned has it in its entry, as a module, an input, an output or a former output;
   - a declared stage that is not being pruned has it in its entry, as an output or a former output.

   Both paths are resolved first (`realpath`), so a use counts whatever name reaches the file: through a folder that is a link, or a link to the file itself. The modules are those of the last run: the package does not read the imports of a declared stage that has not run, only its entry modules.

   For a declared stage, a match of a glob or of an input folder is not a use: a glob that reads old outputs is the defect that a prune removes. For an undeclared stage that stays, such as a `retain` stage, it is one. The lock stores the files that a glob matched and not the pattern, so the package cannot tell them from input paths. These files stay, so they do not make the stage stale when it is declared again.

10. **A record goes only when its file is safe to forget.** That is when the file is deleted, absent, or an output or former output in another entry that stays and keeps its record. For a `retain` stage, the other entry counts only when the policy of its stage is `retain` too: the strictest policy wins while the file is there. The policy of a declared stage is that of its declaration (point 3). An undeclared stage's entry goes as a whole, when this is true of each of its files. A declared stage keeps its entry and its `outputs`, so a prune does not change why it is stale; its former outputs go one by one. A file that stays only because another stage reads it keeps its record, so a later prune finds it.
11. **A `retain` stage keeps its files and its records.** No option overrides the policy. To give the files up, a person deletes them by hand and then names the stage in `targets`. That prune deletes no file, and drops the records by the rule of point 10: when the file is gone, or when another `retain` stage records it. A prune with no targets never drops a record of a `retain` stage: on a fresh clone whose outputs are not in git every file is absent, and the lock would lose the record of paid work.
12. **The files go before the records.** The lock is written after each stage. A prune that stops halfway leaves the records, and the next prune completes it.
13. **A prune deletes only recorded files under the root.** It leaves empty folders, and a file that was added to an output folder after the run. A recorded path of `outputs` or `formerOutputs` that is absolute or goes through `..` is a `LockFileError`. A symbolic link can still lead out of the root, so the prune resolves the real path of the root, of the file's folder and of the file. When the file or its folder is outside the real root, the file stays (`why: 'outside'`) and so does its record. A file that is itself a link inside the root is deleted as `rm` does it: the link goes, and what it leads to stays.

    A check of a path says nothing about what is there at the deletion, so the prune does not check and then delete by path. **It deletes only an entry that it has first renamed, inside the root, to a name that nothing else has, and only when that entry is the file whose bytes it has just read.** The steps (`src/found.ts`):

    1. Open the file without waiting (`O_NONBLOCK`), hash it from the open handle, and decide its fate by point 9. What is no file, such as a folder, a named pipe or a unix socket, counts as absent.
    2. When the fate is `delete`, rename the entry to `.prune-<uuid>` in its own folder. The rename does not follow a final link, and it stays on one file system.
    3. Look at what the prune now holds: its folder still has the real path that was checked, and the entry has the device, inode, size and modification time of the open file.
    4. If so, delete the new name. If not, give the entry its old name back, and decide once more from the disk. A path that changed a second time stays as `modified`.

    When a folder of the path leads elsewhere after step 2, the new name does not exist there, so the deletion fails with `ENOENT` and deletes nothing. The old name is given back with a hard link, or a new symbolic link, which never replaces a file that took the name in the meantime.

14. **One lock belongs to one list of stages.** Two pipelines with one lock would each see the other's stages as undeclared.
15. **The lock is format 3**, with `removalPolicy` and `formerOutputs` in each entry. A lock of any other format is a `LockFileError` in `plan`, `run`, `planPrune` and `prune`. The reader of format 1, its migration, and the reasons `lock-format` and `migrated` go. The message names the way out: convert the lock once, or delete it and run every stage again.

The API that is added:

```ts
/** What happens to a stage's outputs when they are no longer declared. */
type RemovalPolicy = 'delete' | 'retain';

type StageFields = {
  // … the fields of today, and:
  readonly removalPolicy: RemovalPolicy;
};

/** Prunable stages by name. No targets: every prunable stage. */
type PruneSelection = {
  readonly targets?: readonly [string, ...string[]];
};

/** One recorded file that is on the disk and that its stage no longer declares. */
type PruneFile =
  | { readonly action: 'delete'; readonly path: RelativePath }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      readonly why: 'modified';
    }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      readonly why: 'outside'; // a symbolic link puts it outside the root
    }
  | {
      readonly action: 'leave';
      readonly path: RelativePath;
      readonly why: 'used';
      readonly by: string; // the first stage by name that uses it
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
      readonly retained: readonly RelativePath[]; // those on the disk
    }
);

class PrunePlan {
  readonly steps: readonly PruneStep[]; // by stage name
  toJSON(): { readonly steps: readonly PruneStep[] };
  toString(): string; // one line for each file, and one for each entry that goes
}

type PruneEvent =
  /** A file was deleted, or left with its reason. */
  | {
      readonly type: 'file';
      readonly stage: string;
      readonly file: PruneFile;
    }
  /** The policy is `retain` and the stage has files on the disk: they stay. */
  | { readonly type: 'retain'; readonly stage: string }
  /** The stage's entry left the lock. */
  | { readonly type: 'forget'; readonly stage: string };

class Pipeline {
  // … the members of today, and:
  planPrune(selection?: PruneSelection): Promise<PrunePlan>; // reads, never writes
  prune(
    selection?: PruneSelection & { readonly signal?: AbortSignal },
  ): EventStream<PruneEvent>; // an object-mode Readable of Node, typed
}
```

A file that two records being pruned share is deleted once, in the step of the first stage by name whose record has its bytes. A shared file that stays is in the step of each.

Each part, and the leader that has it (the sources are under Confirmation):

| Part                                    | Leader                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A separate call that deletes            | DVC `dvc remove --outs`, Ninja `-t cleandead`, targets `tar_prune()`                                                                                                                                                                                                                                                                                   |
| A list that deletes nothing             | targets `tar_prune_list()`, `npm prune --dry-run`, `git rm --dry-run`                                                                                                                                                                                                                                                                                  |
| Prune by name                           | `dvc remove <target>`, `npm prune <pkg>`                                                                                                                                                                                                                                                                                                               |
| A policy with `delete` and `retain`     | CloudFormation `DeletionPolicy`, Kubernetes reclaim policies                                                                                                                                                                                                                                                                                           |
| The policy outlives the declaration     | CloudFormation applies it when a resource leaves the template. Terraform is the counter-example: `prevent_destroy` goes with the configuration.                                                                                                                                                                                                        |
| An output that a declared stage dropped | Ninja's `CleanDead` works by path, so it does not ask which stage is declared. `tar_prune` keeps only the current children of a declared target. The CDK's policy also covers a declared resource that a change replaces; CloudFormation has a second attribute for it, `UpdateReplacePolicy`. DVC is the counter-example: it does not cover the case. |
| The entry stays until a prune           | Ninja's build log keeps the entry of a dead output while the file exists.                                                                                                                                                                                                                                                                              |
| The entry of a `retain` stage stays     | Kubernetes keeps a retained volume, as "released". CloudFormation is the counter-example: `Retain` keeps the resource "but ensures that it's deleted from CloudFormation's scope".                                                                                                                                                                     |
| A person deletes retained files         | Kubernetes: an administrator reclaims a retained volume by hand.                                                                                                                                                                                                                                                                                       |
| A file that is in use stays             | Ninja's `CleanDead` deletes only a path that is no output and no input. Its inputs are paths; globs are this package's own case.                                                                                                                                                                                                                       |
| A file outside the root stays           | Git's `unlink_entry` deletes nothing when a folder of the path is a symbolic link. DVC refuses a stage outside its repository, and `dvc add` a file inside a linked folder. Bazel's `deleteTreesBelow` does not follow a link.                                                                                                                         |
| An entry is renamed, then deleted       | npm moves a package folder to a name beside it (`retirePath`), deletes it from there, and moves it back when the install fails.                                                                                                                                                                                                                        |
| The stat data tells a changed file      | Git compares the size, times and inode of a file with its index (`match_stat_data`).                                                                                                                                                                                                                                                                   |
| A modified file stays                   | `git rm` refuses a file that differs from the tip of the branch, unless `-f` is given.                                                                                                                                                                                                                                                                 |

A modified file can be a person's edit, or the bytes of a run that failed after it wrote, since a failed run writes no entry. The lock has no record of these bytes, so the package cannot tell which, and leaves the file.

## Considered Options

- **Delete inside a run.** Terraform does it on apply, after its plan. CMake ran Ninja's `cleandead` each time it generated a build, from 3.17, and took it out: "there are use cases where no-longer-generated files should not be removed, such as Qt's TS files".
- **List only, as Snakemake's `--list-untracked`.** The host would delete with its own code, outside the file lock, and the lock would keep the entries.
- **The pending deletions in `Plan`.** `Plan` says what `run` will do with a selection of declared stages, and `run` deletes nothing. A host that wants both prints both.
- **`keep: true`, or an optional policy that defaults to `delete`.** CloudFormation deletes most resources by default. Here a forgotten line would lose paid work, which is the reason of ADR 0008.
- **Read the policy from `trigger`.** `manual` says when a stage runs, not what its outputs cost. An automatic stage can call a paid model.
- **A `force` option for modified or retained files.** `git rm` has one. Here a person deletes the file by hand, and a prune then drops the record: the next one for a `delete` stage, one that names the stage for a `retain` stage.
- **Declare a retained stage again with `'delete'`, run, and remove it.** The run can do the paid work again when the code of the stage changed. After a rename it cannot even be declared: two stages that write one path are an `InvalidPipelineError`.
- **A policy object, as a Strategy.** The policy is data in the lock, read when the code that declared the stage is gone, so an object would need a registry from a name to a class. It has two values and one branch. CloudFormation, the CDK and Kubernetes model it as an enumeration, and it has the form of `trigger`.
- **State the policy at the removal, as Terraform's `removed` block does** (`lifecycle { destroy = false }`). The host would keep a declaration for each stage that it removed.
- **Take over old outputs into `outputs`.** The entry would list files that the stage does not declare, and the stage would be stale at every call.
- **Drop the entry of a `retain` stage and keep its files, as CloudFormation does.** The files would lose the record of what made them. The stage would run again, and pay again, when it is declared again.
- **Leave every file whose path goes through a symbolic link, as Git does.** It is as safe, but a host whose output folder is a link inside the root could never prune it. Git tracks the link itself, so a path beyond one is not its file. Here the stage wrote through the link, so the package resolves it and decides from the real path.
- **Check the path just before the `unlink`,** as Git's `unlink_entry` does. The window gets short, and stays: the check and the deletion look the path up one after the other.
- **Delete relative to an open folder,** as `rm -r` of GNU does with `unlinkat`. Node has no `unlinkat`. A path through `/proc/self/fd` does the same, but only on Linux.
- **Open the file with `O_NOFOLLOW`, and delete by path.** The handle proves what was read and not what the path names at the deletion. The flag looks at the last part of the path only, so it does not see a linked folder.
- **Move the file to one holding folder in the root.** The name of the held file no longer says which folder it came from, so a file from outside the root with the recorded bytes looks like the output. The move also fails with `EXDEV` when an output folder is a mount of its own.
- **Hash the file again after the rename.** It would also see a write that puts the modification time back. But a large file would be under its temporary name for the whole hash, and a prune that is killed then would leave it there. The rename, the look and the deletion take no time that grows with the file.
- **Let any other entry free a `retain` record.** The entry of a `delete` stage would then decide alone, and the next prune would delete paid work. No leader arbitrates between two owners: CloudFormation's import requires that the resource belongs to no other stack.
- **Sweep the output folders for files that no stage owns.** The package cannot tell an old output from a file that a person put there.

## Consequences

- **A stage that is undeclared only for now loses nothing by a run.** Its entry stays, so it is up to date when it comes back. A host that prunes while the stage is out names the other stages in `targets`, or accepts that a `delete` stage runs once more.
- **Files in no lock entry stay invisible.** This covers a file that a stage writes but does not declare, and each file whose entry an earlier version dropped. The host makes the first an output of a stage, and deletes the second by hand once.
- **Two locks over one folder do not see each other.** When a stage moves from one pipeline to another and writes the same path with the same bytes, a prune of the first deletes a file that the second now owns. The second runs that stage again, and pays again when it is paid. Give each lock its own output folder, or read `planPrune` first.
- **Two lists over one lock delete each other's outputs.** The prune of one takes the stages of the other as undeclared (point 14).
- **Two undeclared stages can record one file with other bytes,** such as a stage that was renamed and then removed. A prune of both finds the bytes in one of the two records, and deletes the file. Without the rule of point 9 it would call the file `modified`, though nobody edited it.
- **A renamed stage keeps its old entry until it runs under the new name.** Until then no other entry records the file.
- **A second prune with the same target can be an `UnknownTargetError`,** since the first one left nothing to prune.
- **A prune works on one checkout.** When the lock is in git and the outputs are not, a prune on one machine removes the entries. After a pull, the files on another machine are in no entry. Prune there before the pull. A run has the same limit for former outputs: it records only those on its own disk.
- **A policy change needs one run before the stage is removed.** A stage that goes from `delete` to `retain` and is removed in the same edit is still `delete` in the lock. `planPrune` shows it.
- **A pruned file that a glob matched makes its reader stale,** with the reason `input`, as any deleted input does.
- **Three limits of the deletion remain** (point 13).
  - A write into the file itself is lost when it comes after the look at the held file, from a program that has the file open, or when it puts the modification time back. No file system has a "delete if the bytes are these".
  - The rename, the look at the folder and the look at the entry are three calls. A program that makes the folder a link before the first, a folder again for the second, and a link again for the third could still make the prune take an outside file, when that is also the file that the prune opened and it has the recorded bytes. That needs intent, and write access inside the root.
  - A hard link is a name. A prune deletes the name in the root, and a name outside it keeps the data.
- **A prune that is killed between the rename and the deletion leaves a file `.prune-<uuid>`** that no record names. A person deletes it. The `signal` never stops a prune there.
- **A prune ends with the error of the file system when it cannot give a name back or finish a deletion,** because the path changed again. The held file keeps the name `.prune-<uuid>`, which the message has, and the lock keeps the record. When the folder was a link out of the root at the rename and is a folder again before the name is given back, the held file is an outside file: it stays as `.prune-<uuid>` in the folder that the link led to, with its bytes, and the message has a path in the root where nothing is. For a file that changed after the prune read it, two systems always give this error: a file system without hard links, and Linux with `fs.protected_hardlinks=1` when the file is of another user and the prune may not write it (`link` fails with `EPERM`).
- **A prune ends with `EAGAIN` when another program holds a write lease on a recorded output,** because it opens the file without waiting: the record stays, and a later prune reads the file.
- **Each host adds a policy to each stage, and its lock of format 1 or 2 is refused.** The refusal runs no stage, so it pays for nothing. The other fields are those of format 2, so a host can convert its committed lock once, by an edit that adds the policy and an empty `formerOutputs` to each entry and sets the version, when each package in it has a `sha256:` value. A lock of format 1 records packages by version, so the host first lets 0.8.754, which reads format 1 and writes format 2, convert it; the README has the steps, and says when they save nothing. A host that deletes the lock instead runs its stages again.
- **An operator can read files ahead of the host.** `filter()` of Node asks for the next event before the host takes the last one, and a prune deletes a file to give its event, so it can delete every remaining file. A host that decides at each file whether to go on uses `for await`, or the `signal`.
- **A `retain` stage that is renamed to a `delete` stage keeps its old entry** until a person deletes the file and names the old stage.
- **A file that stays as `outside` keeps its record.** The record goes at the first prune after the link, or the file, is gone.
- **A link stays when the prune that deleted its target stopped before the link.** The next prune cannot read its bytes, so the link is `modified` and keeps its record. A person deletes it.
- **A generated module goes only after its reader has run without it.** A declared stage that no longer imports the file still has it in the `modules` of its entry until its next run.

## Confirmation

Sources, read on 2026-12-24:

- DVC 3.67.1: [`dvc remove`](https://doc.dvc.org/command-reference/remove) deletes outputs only with `--outs`. `dump_stages` in [`dvc/dvcfile.py`](https://github.com/iterative/dvc/blob/3.67.1/dvc/dvcfile.py) ([lines 427-453](https://github.com/iterative/dvc/blob/3.67.1/dvc/dvcfile.py#L427-L453)) updates the entries of the stages it is given and drops none.
- Ninja 1.13.2: `Cleaner::CleanDead` ([`src/clean.cc`](https://github.com/ninja-build/ninja/blob/v1.13.2/src/clean.cc#L127-L148) lines 127-148); `IsPathDead` ([`src/ninja.cc`](https://github.com/ninja-build/ninja/blob/v1.13.2/src/ninja.cc#L178-L196) lines 178-196).
- targets 1.12.1: [`tar_prune`](https://docs.ropensci.org/targets/reference/tar_prune.html) leaves `format = "file"` files alone, and points to `tar_prune_list()` to list "without actually removing anything". `tar_prune_inner` ([`R/tar_prune.R`](https://github.com/ropensci/targets/blob/1.12.1/R/tar_prune.R#L88-L114) from line 88) keeps the declared names and their current children, and discards the rest.
- Snakemake 9.27.2: `list_untracked` ([`src/snakemake/dag.py`](https://github.com/snakemake/snakemake/blob/v9.27.2/src/snakemake/dag.py#L3180-L3200) lines 3180-3200) only prints.
- CMake: [commit 73a961eaba](https://gitlab.kitware.com/cmake/cmake/-/commit/73a961eaba), "Ninja: Remove cleandead on regeneration" (2020-12-14).
- [`npm prune`](https://docs.npmjs.com/cli/v11/commands/npm-prune), with package names and `--dry-run`.
- Symbolic links, Git 2.51.0: `unlink_entry` ([`entry.c`](https://github.com/git/git/blob/v2.51.0/entry.c#L595-L608) lines 595-608) returns when `check_leading_path` finds a component that is not a folder. DVC 3.67.1: `check_stage_path` ([`dvc/stage/utils.py`](https://github.com/iterative/dvc/blob/3.67.1/dvc/stage/utils.py#L25-L44)) raises "is outside of DVC repo", by the text of the path, and [`dvc/utils/__init__.py`](https://github.com/iterative/dvc/blob/3.67.1/dvc/utils/__init__.py#L289-L302) refuses files "inside symlinked directories". Bazel 8.0.0: `deleteTreesBelow` ([`FileSystem.java`](https://github.com/bazelbuild/bazel/blob/8.0.0/src/main/java/com/google/devtools/build/lib/vfs/FileSystem.java#L249-L250) line 250) asks `isDirectory(dir, /*followSymlinks=*/ false)`. The `--one-file-system` and `--preserve-root` of GNU `rm` guard a recursive delete, which a prune never does.
- Rename, then delete: npm 11.6.2, [`retire-path.js`](https://github.com/npm/cli/blob/v11.6.2/workspaces/arborist/lib/retire-path.js), and `_retireShallowNodes` and its rollback in [`reify.js`](https://github.com/npm/cli/blob/v11.6.2/workspaces/arborist/lib/arborist/reify.js#L492-L531). Git 2.51.0, `match_stat_data` in [`statinfo.c`](https://github.com/git/git/blob/v2.51.0/statinfo.c#L63).
- A probe on Linux 6.18 with Node 26.15.0, 2026-12-24: each considered form of the deletion lost the outside file when the folder was swapped, except the rename beside the file and `/proc/self/fd`. macOS was not probed; only `rename`, `realpath`, `lstat`, `link`, `symlink` and `unlink` of POSIX are used, and a symbolic link is never given to `link`, which follows it on macOS.
- Git 2.51.0: [`git rm`](https://git-scm.com/docs/git-rm), "The files being removed have to be identical to the tip of the branch", with `-f` and `--dry-run`.
- [CDK `RemovalPolicy`](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.RemovalPolicy.html), [CloudFormation `DeletionPolicy`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html), [CloudFormation `UpdateReplacePolicy`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-updatereplacepolicy.html), [Kubernetes reclaim policies](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#reclaiming), [Terraform, a resource removed from the configuration](https://developer.hashicorp.com/terraform/language/resources/destroy), [Terraform `prevent_destroy`](https://developer.hashicorp.com/terraform/language/block/resource) and its [`removed` block](https://developer.hashicorp.com/terraform/language/block/removed).

The tests, through `Pipeline`, in `src/prune.test.ts`, and one of `removeIf` in `src/found.test.ts`:

- a run keeps the entry and the files of an undeclared stage, and the stage is up to date when it is declared again;
- `planPrune` changes no byte of the lock or the files, and `prune` then does what it listed;
- a declared stage that drops an output: a prune before its next run and a prune after it both delete the file, and the stage's other outputs stay;
- a run takes over a former output that is on the disk, and an edit or a deletion of it does not make the stage stale, and the stage's `identity` does not change;
- A and B are undeclared and B reads A's file: a prune of A leaves the file and A's entry, and a later prune of all deletes it;
- a `retain` stage keeps its files and its entry, also as a target; when a person deleted the files, a prune that names it drops the entry, and a prune with no targets does not;
- a file that an undeclared `retain` stage matched with a glob stays, and one that only the glob of a declared stage matches is deleted;
- a modified file stays with its record, and the record goes at the next prune after a person deleted the file;
- a renamed stage: the old entry stays until the new name has run, and then goes while the file stays;
- a file that two undeclared stages record with other bytes is deleted when both are pruned;
- a target with nothing to prune is an `UnknownTargetError` whose `known` has the prunable stages;
- a changed policy is in the lock after a run that skips every stage;
- a prune that is aborted between two files is completed by the next one;
- a prune during a run is a `PipelineBusyError`, a lock of format 2 is a `LockFileError`, and so is a recorded output path with `..`.
- a recorded file that a symbolic link puts outside the root stays: a folder that became a link after the run, a linked parent folder, a link as the file itself, and a link that leads out and back in;
- a file that a staying stage uses stays under any name: a renamed folder with a link from the old name, a linked output folder, and a link to or from the file;
- a prune of a root that is itself reached through a link deletes as it does without the link;
- a file that two pruned stages record under two names is listed once;
- a file that a `retain` and a `delete` stage record outlives a prune that names the `retain` stage, or both, and a prune of all after it;
- a file that an undeclared `retain` stage records, as an output or a former output, is used by it;
- a file that a staying stage runs as code is used by it;
- a folder that becomes a link out of the root after its file is decided costs no outside file: one with the same bytes, one with other bytes, and a hard link to the file;
- a file that is replaced, edited, made a link or a folder, or deleted after it is decided keeps what is there now;
- a recorded link and the recorded file that it leads to both go, in any order, and a link that leads to nothing stays with its record;
- a named pipe at a recorded path counts as absent, and neither call waits for a writer;
- a unix socket at a recorded path counts as absent;
- a recorded file whose open is refused ends both calls with that error, and keeps its record;
- `removeIf`: a folder that becomes a link out of the root between the check and the deletion costs no outside file.

The tests of `Pipeline` change the path from the `signal`, which the prune asks after the decision and before the rename, so no test is a race. Each rule of the change of 2026-12-24 has a mutant that at least one of these tests kills. A prune that checks the path and then deletes by path, with no rename, fails only when the folder is swapped after the check, where a prune asks its host nothing. `removeIf` takes the check as a function, so its test swaps the folder there and replaces no function of Node; `src/found.ts` exports it for that test, and the package does not. One mutant has no test here: giving a symbolic link its name back with `link` differs only on macOS.
