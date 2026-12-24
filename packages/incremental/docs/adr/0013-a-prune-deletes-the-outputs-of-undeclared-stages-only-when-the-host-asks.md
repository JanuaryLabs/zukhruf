# A prune deletes the outputs of undeclared stages, only when the host asks

Status: Proposed 2026-12-24 (backlog #10035).

Decision-makers: Ezz, on 2026-12-24, on how the outputs of removed stages go (asked on capricious #9178): "learn from leaders", which #10035 reads as "on request only"; the implementer session of #10035, on the rest, from the leaders below.

This is a design for review. Nothing of it is built. The [recipe](../recipes/delete-the-outputs-of-a-removed-stage.md) shows it as a caller writes it.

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
2. **Each stage declares `removalPolicy: 'delete' | 'retain'`.** It is required, as `trigger` is, so a forgotten line cannot delete paid work. It belongs to the stage and not to each output, because one run makes all outputs of a stage, so they cost the same to make again.
3. **The lock records the policy.** The declaration is gone when a prune needs it. A run writes the policy of each declared stage that has an entry, also of a stage it does not select, before the first stage runs and only when one differs. A changed policy is not a reason to be stale: it changes no output. A prune takes the policy of a declared stage from its declaration, and that of an undeclared stage from the lock.
4. **A run keeps the entries of undeclared stages.** Only a prune removes one. A stage that is declared again finds its entry, and is up to date when nothing it uses changed.
5. **The lock records former outputs.** Each entry has `formerOutputs`, a path to sha256 as `outputs` is. When a stage has run, its new entry takes over each file of the old `outputs` and `formerOutputs` that the new `outputs` lacks and that is still on the disk, with its recorded sha256. `{}` means none. `formerOutputs` is not compared, so it makes no stage stale, and it is not part of the stage's `identity` ([ADR 0012](./0012-a-stage-gets-its-own-fingerprint-to-key-its-partial-progress.md)), which hashes the definition, modules, packages and inputs only.
6. **A prune looks at the recorded files that their stage no longer declares.** For an undeclared stage, these are all files of `outputs` and `formerOutputs`. For a declared stage, they are the same files less those that one of its declared outputs is or holds. So a prune finds a dropped output before the next run of the stage as well as after it.
7. **`planPrune` lists, `prune` deletes.** `planPrune` reads and writes nothing. `prune` takes the file lock of `run` ([ADR 0007](./0007-one-run-at-a-time-holds-the-file-lock-of-the-lock.md)), decides again from the disk, and gives a stream of events ([ADR 0006](./0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md)). One function decides for both, so the list and the deletion differ only when the disk or the lock changed between the two calls.
8. **A `PruneSelection` names the stages to prune.** A stage is prunable when it is undeclared, or when it is declared and the lock records a file that it no longer declares. No targets is every prunable stage. A target that is not prunable is an `UnknownTargetError`: `known` lists the prunable stages, and the message says so. It is not `Selection`, whose names are declared stages and whose default is the automatic ones.
9. **The disk decides the fate of each file of a `delete` stage.** The first row that fits applies:

   | The file on the disk                          | Fate                                            |
   | --------------------------------------------- | ----------------------------------------------- |
   | It is not there                               | Nothing to do, and it is not listed.            |
   | It is in use                                  | It stays (`why: 'used'`, `by` names the stage). |
   | Its bytes are those of no record being pruned | It stays (`why: 'modified'`).                   |
   | Its bytes are those of a record being pruned  | It is deleted.                                  |

   A record is being pruned when its stage is selected and has the policy `delete`. A file is in use when one of these is true:

   - a declared stage has it as an output, inside an output folder, or as an input path;
   - an undeclared stage that is not being pruned has it in its entry, as an input, an output or a former output;
   - a declared stage that is not being pruned has it in its entry, as an output or a former output.

   For a declared stage, a match of a glob or of an input folder is not a use: a glob that reads old outputs is the defect that a prune removes. For an undeclared stage that stays, such as a `retain` stage, it is one. The lock stores the files that a glob matched and not the pattern, so the package cannot tell them from input paths. These files stay, so they do not make the stage stale when it is declared again.

10. **A record goes only when its file is safe to forget.** That is when the file is deleted, absent, or an output or former output in another entry that stays and keeps its record. An undeclared stage's entry goes as a whole, when this is true of each of its files. A declared stage keeps its entry and its `outputs`, so a prune does not change why it is stale; its former outputs go one by one. A file that stays only because another stage reads it keeps its record, so a later prune finds it.
11. **A `retain` stage keeps its files and its records.** No option overrides the policy. To give the files up, a person deletes them by hand and then names the stage in `targets`. That prune deletes no file, and drops the records by the rule of point 10. A prune with no targets never drops a record of a `retain` stage: on a fresh clone whose outputs are not in git every file is absent, and the lock would lose the record of paid work.
12. **The files go before the records.** The lock is written after each stage. A prune that stops halfway leaves the records, and the next prune completes it.
13. **A prune deletes only recorded files under the root.** It leaves empty folders, and a file that was added to an output folder after the run. A recorded path of `outputs` or `formerOutputs` that is absolute or goes through `..` is a `LockFileError`. The check reads the path only: it does not see a folder that is a symbolic link to a place outside the root.
14. **One lock belongs to one list of stages.** Two pipelines with one lock would each see the other's stages as undeclared.
15. **The lock is format 3**, with `removalPolicy` and `formerOutputs` in each entry. A lock of any other format is a `LockFileError` in `plan`, `run`, `planPrune` and `prune`. The reader of format 1, its migration, and the reasons `lock-format` and `migrated` go.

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
  ): Readable; // object mode, PruneEvent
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
- **An edit between the hash of a file and its deletion is lost.** The file system has no "delete if the bytes are these", so the check comes just before the `unlink`.
- **Each host adds a policy to each stage, and its lock of format 2 is refused.** The refusal runs no stage, so it pays for nothing. The other fields are those of format 2, so a host can convert its committed lock once, by an edit that adds the policy and an empty `formerOutputs` to each entry and sets the version, when each package in it has a `sha256:` value. A host that deletes the lock instead runs its stages again.
- When this is built, `CONTEXT.md` gains "Undeclared stage", "Former output", "Removal policy" and "Prune", and the README changes with the code.

## Confirmation

Sources, read on 2026-12-24:

- DVC 3.67.1: [`dvc remove`](https://doc.dvc.org/command-reference/remove) deletes outputs only with `--outs`. `dump_stages` in [`dvc/dvcfile.py`](https://github.com/iterative/dvc/blob/3.67.1/dvc/dvcfile.py) ([lines 427-453](https://github.com/iterative/dvc/blob/3.67.1/dvc/dvcfile.py#L427-L453)) updates the entries of the stages it is given and drops none.
- Ninja 1.13.2: `Cleaner::CleanDead` ([`src/clean.cc`](https://github.com/ninja-build/ninja/blob/v1.13.2/src/clean.cc#L127-L148) lines 127-148); `IsPathDead` ([`src/ninja.cc`](https://github.com/ninja-build/ninja/blob/v1.13.2/src/ninja.cc#L178-L196) lines 178-196).
- targets 1.12.1: [`tar_prune`](https://docs.ropensci.org/targets/reference/tar_prune.html) leaves `format = "file"` files alone, and points to `tar_prune_list()` to list "without actually removing anything". `tar_prune_inner` ([`R/tar_prune.R`](https://github.com/ropensci/targets/blob/1.12.1/R/tar_prune.R#L88-L114) from line 88) keeps the declared names and their current children, and discards the rest.
- Snakemake 9.27.2: `list_untracked` ([`src/snakemake/dag.py`](https://github.com/snakemake/snakemake/blob/v9.27.2/src/snakemake/dag.py#L3180-L3200) lines 3180-3200) only prints.
- CMake: [commit 73a961eaba](https://gitlab.kitware.com/cmake/cmake/-/commit/73a961eaba), "Ninja: Remove cleandead on regeneration" (2020-12-14).
- [`npm prune`](https://docs.npmjs.com/cli/v11/commands/npm-prune), with package names and `--dry-run`.
- Git 2.51.0: [`git rm`](https://git-scm.com/docs/git-rm), "The files being removed have to be identical to the tip of the branch", with `-f` and `--dry-run`.
- [CDK `RemovalPolicy`](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.RemovalPolicy.html), [CloudFormation `DeletionPolicy`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html), [CloudFormation `UpdateReplacePolicy`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-updatereplacepolicy.html), [Kubernetes reclaim policies](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#reclaiming), [Terraform, a resource removed from the configuration](https://developer.hashicorp.com/terraform/language/resources/destroy), [Terraform `prevent_destroy`](https://developer.hashicorp.com/terraform/language/block/resource) and its [`removed` block](https://developer.hashicorp.com/terraform/language/block/removed).

The tests to write, through `Pipeline`:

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
