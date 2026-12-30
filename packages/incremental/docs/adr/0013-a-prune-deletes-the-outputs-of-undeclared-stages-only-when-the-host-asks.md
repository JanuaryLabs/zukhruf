# A prune deletes the outputs of undeclared stages, only when the host asks

Changed 2026-12-26 (#10330): the consequence on a use that cannot be followed now says which recorded file is a use of its own stage, as point 9 decides. Before, it said that no recorded file of the stage that is being pruned is one, which is wrong for a declared stage that dropped one output and still records another. Six tests are new (Confirmation). What a prune does did not change.

Changed 2026-12-26 (#10686): the package no longer has the class `LinkTextError`, which nothing threw since #10574, below. What a prune does did not change.

Changed 2026-12-25 (#10616): no prune starts for a root at or under a folder on the working path whose name is not UTF-8, because the constructor of `Pipeline` refuses the root with `DiskNameError` ([ADR 0002](./0002-a-pipeline-checks-its-stages-in-its-constructor.md), "Changed"). Before, the prune deleted the recorded files of another folder, the one with U+FFFD in place of the bytes.

Changed 2026-12-25 (#10853, #10861): a use is each link and each file that the disk goes through when somebody opens its path, and for an output that is a folder, when somebody opens any path in it (point 9). A deletion still removes only the link, and not what it leads to (point 13). Three results changed:

- **A file that a link in an output folder of a declared stage leads to is `used`,** at any depth, also through a folder that such a link leads to, inside the root or not. Before, the prune deleted a file that only such a link reached, and the stage was up to date with a broken output.
- **A recorded link to a folder is `used` when a use only goes through it,** such as `z` for the output `z/f`. Before, it was `modified`, and the recipe told a person to delete it. The sentence of #10673 on this, below, is over.
- **A folder in an output, or behind a link in one, that refuses its listing ends the prune with `EACCES`** before it deletes anything. Before, the prune did not look there.

Two ways in an output folder can still end too early, and the file behind them goes, as before this change (#10981). A way with more than 20 links in the place of a folder can end at random, because Linux can refuse such a path with `ELOOP`. A way whose links have long texts ends when the path that the prune joins from them is longer than the system takes (4,096 bytes on Linux), and a reader has no such limit.

Changed 2026-12-25 (#10673): a recorded link that leads to a folder, or to another thing that is no file, such as a device, is on the disk, and stays with its record. The rows of point 9 decide it: a `delete` stage leaves it as `outside` or `used` when that is so, such as when a declared stage has the link as an output, and else as `modified`, since there are no bytes to compare. A use that only goes through the link, such as the output `z/f` when `z` is the link, does not count as a use of the link (no longer since #10861, above). Before, the link counted as absent, so a prune that named the stage dropped the record while the link stayed. A folder at a recorded path, which is no link, still counts as absent (point 13): it is not the recorded file. A prune looks at the kind before it opens anything, as [`index_path`](https://github.com/git/git/blob/v2.51.0/object-file.c#L1272-L1304) of Git does, and opens only a file or a link that leads to one (point 13): to open a pipe takes the message of a program that waits for a reader.

Changed 2026-12-25 (#10574): the prune follows a use as bytes, and what the lock records, an event names or the prune deletes stays a string (point 9). Two results changed:

- **A use through a link whose text is not UTF-8 keeps its file as `used`,** and the prune deletes each other file. Before, it ended with `LinkTextError` and deleted nothing (#10207, below). Nothing throws that class now, and the package still exports it (no longer since #10686, above).
- **A recorded link with such a text goes when this prune deleted its target,** as one with a UTF-8 text does. Before, it stayed as `modified`.

Changed 2026-12-25 (#10703): the tests take their moment from the access time of the file, no longer from the `signal` (Confirmation), and a test of `find` and `remove` changes the file between the decision and the rename. The decision did not change.

Changed 2026-12-25 (#10208): a recorded link that leads to nothing, or that cannot be followed, is on the disk in each part of the decision, and a prune decides every file before it deletes the first one.

- **A `retain` stage lists such a link, and it keeps its record** (points 10 and 11). Before, it counted as absent, so a prune that named the stage dropped the entry while the link stayed.
- **A run records such a link as a former output** (point 5). Before, the run dropped its record, and no later prune listed the link.
- **A recorded file that is a link which cannot be followed stays as `modified`** (point 9): it is in a loop of links by now, has a name that is too long, or goes through a folder that the process may not enter. Before, the prune ended with `ELOOP`, `ENAMETOOLONG` or `EACCES` when it came to the file, after it had deleted the files before it, and so did each later prune. A file in a folder that lists its names and may not be entered did the same, and stays as `modified` too.
- **A run keeps the record of a former output that it cannot look up,** for the same reasons (point 5). Before, the run ended with the error after the stage had done its work, and recorded none of it.
- **A prune decides every file before it deletes the first one** (point 7). An error that says nothing about a path, such as `EIO`, or `EACCES` for a file that may not be read, ends the prune with each file still there. Before, the prune decided a file, deleted it, and went to the next, so such an error came after deletions. Each file that the prune decides from its bytes is now read twice. An error that first appears at the second look still comes after deletions (Consequences).
- **Both policies ask one function what is at a path** (`locate` in `src/location.ts`). Before, a `retain` stage took a folder at a held name as absent, so a prune that named the stage dropped the record, while a `delete` stage kept it as `modified` (point 16).

Changed 2026-12-25 (#10207): the next prune finds the file that a killed or failed prune left under its `.prune-…` name, lists it and decides it as the file that it was (point 16), and no stage reads such a file as an input or an output (point 17). The name now ends in a hash of the name that the file had. Before, the next prune dropped the record of the file, nothing named the file, and a stage whose input was the folder read it and was stale. Three more parts of the decision changed with it:

- **A file is in use when the way of a use meets it** (point 9). The prune follows each use one link at a time, as the disk does, and compares names and files by device and inode. Before, it compared resolved paths as text. That missed a link to the held name, a link with `..` after a linked folder, a chain through a held link, and a name in other letter case, and each miss could delete the only copy of a file.
- **A link whose text is not UTF-8 ends the prune when it is the last part of a path on the way of a use** (point 9; no longer since #10574, above). Node gives such a text with U+FFFD in place of its bytes, so the way would end at a name that is not there, and the prune would delete the file that the use needs.
- **A recorded file in a folder whose real path is not UTF-8 stays as `modified`** (point 9). Before, the prune took the path with U+FFFD in place of the bytes. When a folder with that name was beside the real one, the prune deleted the file in it, which no record names; when none was, the file counted as absent and lost its record.
- **The other files that a declared stage records stay while the prune deletes a dropped output of that stage** (point 9). Before, a pruned stage used none of its recorded files, so a file that it recorded through a link and that another stage recorded under its own name was deleted.
- **A stage with a held file is prunable** (points 8 and 16).

Changed 2026-12-25 (#10206): a named pipe or a unix socket at a recorded path counts as absent, and a prune opens a pipe without waiting for a writer (point 13; since #10673, above, only one that takes the place of a file between the look and the open). When the open is refused, the kind decides, not the error code: anything that is no regular file, such as a socket, a device or a folder that the process may not read, counts as absent, while a regular file ends the call with the error of the open and keeps its record. Before, `planPrune` and `prune` waited until a program wrote to the pipe, and `prune` held the file lock; at a socket, both failed. The rename before the deletion has a test in the suite. Consequences names two more cases of a held file that stays, and a file under a write lease.

Changed 2026-12-24 (#10035, after a review of the build, before the first release):

- **Paths are compared as the disk resolves them** (points 9 and 13). A file that a symbolic link puts outside the root stays, with `why: 'outside'`, and a file that a staying stage uses is found under any name. Before, a prune compared the recorded text, and deleted through a link a file outside the root, and a declared, retained output.
- **A prune takes the file before it decides that it may delete it** (point 13). Before, it checked the path and then deleted by path, so a folder that became a link in between could cost a file outside the root.
- **A recorded link whose target is gone is still a file on the disk** (point 9). Before, it counted as absent, and lost its record while the link stayed.
- **`retain` wins while any retained entry records the file** (points 10 and 11). Before, naming a `retain` stage dropped its entry when a `delete` stage also recorded the file, and a later prune deleted the file.
- **A file that a staying stage runs as code is in use** (point 9).
- **The constructor refuses a stage whose `removalPolicy` is not one of the two** (point 2), and the refusal of a lock of another format says what to do next (point 15).

Status: Accepted 2026-12-24 (backlog #10035).

Decision-makers: Ezz, on 2026-12-24, on how the outputs of removed stages go (asked on capricious #9178): "learn from leaders", which #10035 reads as "on request only"; the implementer session of #10035, on the rest, from the leaders below; Ezz, on 2026-12-24, on whether to build the design: "Build it"; a subagent of the capricious session 769dd6c7, on 2026-12-25, on the two passes of a prune (#10208), from `git clean`, rsync and the probes below; the capricious session 2798e504, on 2026-12-25, on a use as bytes (#10574), from Cargo and the probe under Considered Options.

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
7. **`planPrune` lists, `prune` deletes.** `planPrune` reads and writes nothing. `prune` takes the file lock of `run` ([ADR 0007](./0007-one-run-at-a-time-holds-the-file-lock-of-the-lock.md)), decides again from the disk, and gives a stream of events ([ADR 0006](./0006-the-package-prints-nothing-and-a-run-is-a-stream-of-events.md)). The stream reads no event ahead, so a host that stops its `for await` at a file has lost no file after it. One function decides for both, so the list and the deletion differ only when the disk or the lock changed between the two calls. `prune` first makes the whole list as `planPrune` does and deletes nothing, so an error that leaves a file undecided ends it there. Then it decides each file again, just before it deletes it. An error that first appears after that, at the second look, ends the prune too, and then the files before it are gone; the stage it was at keeps its records.
8. **A `PruneSelection` names the stages to prune.** A stage is prunable when it is undeclared, or when it is declared and the lock records a file that it no longer declares, or that an earlier prune holds (point 16). No targets is every prunable stage. A target that is not prunable is an `UnknownTargetError`: `known` lists the prunable stages, and the message says so. It is not `Selection`, whose names are declared stages and whose default is the automatic ones.
9. **The disk decides the fate of each file of a `delete` stage.** The first row that fits applies:

   | The file on the disk                          | Fate                                            |
   | --------------------------------------------- | ----------------------------------------------- |
   | It is not there                               | Nothing to do, and it is not listed.            |
   | It is outside the root (point 13)             | It stays (`why: 'outside'`).                    |
   | It is in use                                  | It stays (`why: 'used'`, `by` names the stage). |
   | Its bytes are those of no record being pruned | It stays (`why: 'modified'`).                   |
   | Its bytes are those of a record being pruned  | It is deleted.                                  |

   A symbolic link has the bytes of the file that it leads to. When this prune has deleted that file, they are the bytes that it had, so the link goes too, as `planPrune` lists it. The bytes of any other link that leads to nothing cannot be read, so it stays as `modified`. A link that cannot be followed leads to nothing too. These are the errors that [path_resolution(7)](https://man7.org/linux/man-pages/man7/path_resolution.7.html) lists: `ENOENT`, `ENOTDIR`, `ELOOP`, `ENAMETOOLONG` and `EACCES`. Any other error says nothing about the path, and ends the prune.

   A file in a folder that the process may not enter stays as `modified`, and so does a link to a file whose real path is longer than the system gives. A file whose folder has a real path that is not UTF-8 stays as `modified` too, before any row but the first, and so does a link that leads to a file in such a folder, also when its bytes are those of the record. The lock names a module by a string, so it cannot record that a declared stage imports a file there, and the prune has no proof that none does. It is listed at each prune until a person gives the folder a UTF-8 name, or deletes the file.

   A record is being pruned when its stage is selected and has the policy `delete`. A file is in use when one of these is true:

   - a declared stage has it as an output, inside an output folder, as an input path, or as an entry module of its `code`;
   - a declared stage has it in its entry, in `modules`, also when the prune selects the stage for a dropped output;
   - an undeclared stage that is not being pruned has it in its entry, as a module, an input, an output or a former output;
   - a declared stage has it in its entry, as an output or a former output, less those that the prune selects the stage for.

   **A file is in use when the way of a use meets it**, whatever name reaches it (`src/uses.ts`). The way starts at the path of the use and goes on one link at a time. At each step it has a name, which is the device and inode of the folder with the last part of the path, and, when something is there, the device and inode of that. At a link it goes on at the text of the link, from the folder of the link. A link in the place of a folder is on the way too, when it leads to a folder. The system refuses the path at any other link there, so that one is in the way of the use and no part of it. The way is followed as bytes, so no name on it needs to be UTF-8. The text is never shortened, because `..` after a linked folder is the parent of the folder that the link leads to. At a name where nothing is, it goes on at each held file that had that name (point 16). It ends at a file, at a folder that does not exist, and where it has been before.

   The way of a use meets a file when it has one of these: the name of the file, the name that the lock records for it, its device and inode, or those of what it leads to when it is a link. The way of an output also meets each file inside a folder at a step of it, at any depth, and goes on through each link in that folder, also into a folder that the link leads to, inside the root or not. Each folder is listed once. The root and the folders above it are never listed, because each recorded file is inside them. Of a link in the place of a folder, only the link is met, and not the files of the folder that it leads to. Two names in one folder are the same when they differ only in letter case, in Unicode form, or in characters that show nothing, because a disk can take them for one. On a disk that tells them apart, this keeps a file that could go. A name that is not UTF-8 is the same only as one with the same bytes.

   The prune follows every use before it deletes the first file. An error other than "nothing is there" ends the prune with that error, and nothing is deleted: `EACCES` for a folder that it may not enter, and `ELOOP` for a loop of links. Each name that the package reads from the disk goes through `src/disk-names.ts`, which gives a string only when the bytes are UTF-8, and a lint rule refuses another reader. The modules are those of the last run: the package does not read the imports of a declared stage that has not run, only its entry modules. A run that ends with a `DiskNameError` records no modules either, so a file that only its imports reach can go.

   For a declared stage, a match of a glob or of an input folder is not a use: a glob that reads old outputs is the defect that a prune removes. For an undeclared stage that stays, such as a `retain` stage, it is one. The lock stores the files that a glob matched and not the pattern, so the package cannot tell them from input paths. These files stay, so they do not make the stage stale when it is declared again.

10. **A record goes only when its file is safe to forget.** That is when the file is deleted, absent, or an output or former output in another entry that stays and keeps its record. For a `retain` stage, the other entry counts only when the policy of its stage is `retain` too: the strictest policy wins while the file is there. The policy of a declared stage is that of its declaration (point 3). An undeclared stage's entry goes as a whole, when this is true of each of its files. A declared stage keeps its entry and its `outputs`, so a prune does not change why it is stale; its former outputs go one by one. A file that stays only because another stage reads it keeps its record, so a later prune finds it.
11. **A `retain` stage keeps its files and its records.** No option overrides the policy. To give the files up, a person deletes them by hand and then names the stage in `targets`. That prune deletes no file, and drops the records by the rule of point 10: when the file is gone, or when another `retain` stage records it. A prune with no targets never drops a record of a `retain` stage: on a fresh clone whose outputs are not in git every file is absent, and the lock would lose the record of paid work.
12. **The files go before the records.** The lock is written after each stage. A prune that stops halfway leaves the records, and the next prune completes it.
13. **A prune deletes only recorded files under the root.** It leaves empty folders, and a file that was added to an output folder after the run. A recorded path of `outputs` or `formerOutputs` that is absolute or goes through `..` is a `LockFileError`. A symbolic link can still lead out of the root, so the prune resolves the real path of the root, of the file's folder and of the file. When the file or its folder is outside the real root, the file stays (`why: 'outside'`) and so does its record. A file that is itself a link inside the root is deleted as `rm` does it: the link goes, and what it leads to stays.

    A check of a path says nothing about what is there at the deletion, so the prune does not check and then delete by path. **It deletes only an entry that it has first renamed, inside the root, to a name that nothing else has, and only when that entry is the file whose bytes it has just read.** The steps (`src/found.ts`):

    1. Look at the kind of the entry. What is no file and no link, such as a folder, a named pipe or a unix socket, counts as absent, and a link that leads to no file is not opened. Open a file without waiting (`O_NONBLOCK`, for a pipe that takes its place after the look), hash it from the open handle, and decide its fate by point 9.
    2. When the fate is `delete`, rename the entry to `.prune-<uuid>-<hash>` in its own folder, where the hash is the sha256 of the name that the entry had (point 16). The rename does not follow a final link, and it stays on one file system.
    3. Look at what the prune now holds: its folder still has the real path that was checked, and the entry has the device, inode, size and modification time of the open file.
    4. If so, delete the new name. If not, give the entry its old name back, and decide once more from the disk. A path that changed a second time stays as `modified`.

    When a folder of the path leads elsewhere after step 2, the new name does not exist there, so the deletion fails with `ENOENT` and deletes nothing. The old name is given back with a hard link, or a new symbolic link, which never replaces a file that took the name in the meantime.

14. **One lock belongs to one list of stages.** Two pipelines with one lock would each see the other's stages as undeclared.
15. **The lock is format 3**, with `removalPolicy` and `formerOutputs` in each entry. A lock of any other format is a `LockFileError` in `plan`, `run`, `planPrune` and `prune`. The reader of format 1, its migration, and the reasons `lock-format` and `migrated` go. The message names the way out: convert the lock once, or delete it and run every stage again.
16. **The next prune decides a held file that an earlier prune left.** A held file is one that a prune renamed (point 13). When the prune is killed, or cannot finish, the file keeps the held name. Before it decides anything, a prune looks once in the folder of each recorded file, also of one that is declared, for held names with the hash of the file's name. A stage with a held file is prunable. `planPrune` and `prune` list each one under its held name, as a `PruneFile` of the stage's step, or in `retained` for a `retain` stage. **From then on a held file is the recorded file that it was**, and the rows of point 9 decide it, and a use meets it at its recorded name as well as at its held name:

    - It is `used` when a stage that stays needs the recorded path, also when nothing is at that path now, or reaches the held file through a link to its held name. It can be the only copy of a paid output. When the held file is itself a link, a use of its recorded path also uses what the link leads to. It stays also when the stage has written the path again: a prune deletes no bytes that a declared stage can still record.
    - It is deleted when no use meets it and its bytes are those of a record being pruned, as the first prune decided. A recorded link to it goes too.
    - It stays as `modified` when it has other bytes, until a person deletes it. So does a folder with a held name, and a held link whose target the killed prune had already deleted. A `retain` stage lists each of them in `retained`.

    While a held file stays, an entry with its recorded path stays too, by point 10: its own, or that of the stage that has the path now. So each later prune lists it. A run also keeps a former output whose file is held, or whose folder refuses its listing.

17. **A held file is no input and no output.** A path input, a glob, and an output folder leave out each file with a held name, and each file in a folder with one. Only the exact form of the name counts, so a file of a person such as `.prune-notes` is an input.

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

/** One recorded file that is on the disk and that its stage no longer declares, also under a held name. */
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
| A name is a folder and a last part      | coreutils: before `cp -b` and `mv -b` move a file aside, `same_nameat` compares the device and inode of the two parent folders, and the last part of the two paths. A comment there asks "What about case insensitive file systems ?".                                                                                                                 |
| A link keeps what it leads to           | Nix: a link in `gcroots` keeps the store path. Bazel and Gradle read an output folder through its links, at any depth. Nx and Turborepo are the counter-example: they store the link as text.                                                                                                                                                          |
| A held file is still the file it was    | dpkg renames a file beside itself. After a kill, when nothing is at the name, the next run first puts the renamed file back, and then decides.                                                                                                                                                                                                         |
| An entry is renamed, then deleted       | npm moves a package folder to a name beside it (`retirePath`), deletes it from there, and moves it back when the install fails.                                                                                                                                                                                                                        |
| The next prune deletes a held file      | `git prune` deletes the `tmp_obj_` files that a stopped write left, and lists them with `-n`. Bazel deletes the `_moved_trash_dir` of an earlier server when it starts. Ninja is the counter-example: it writes over `.ninja_log.recompact` the next time, and names it nowhere.                                                                       |
| No stage reads a held file              | Git reads a loose object only under a name that is a hash, so a `tmp_obj_` file is never an object. DVC ignores its own `.dvc/` folder in every data folder.                                                                                                                                                                                           |
| The stat data tells a changed file      | Git compares the size, times and inode of a file with its index (`match_stat_data`).                                                                                                                                                                                                                                                                   |
| Every file is decided before a deletion | `git clean` makes its whole list first, and dies at a file that it cannot look up; then it deletes. rsync supports only "no deletion after an I/O error" (unless `--ignore-errors` is given): `--delete-during`, its default since 3.0.0, deletes folder by folder. `find -delete` is the counter-example: it deletes as it walks.                     |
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
- **Delete a held file whose path a declared stage has written again.** The file is a second copy then, but only when the bytes are the same, and the stage can be a `retain` stage. The person who reads `used` sees both files and deletes the held one.
- **Compare the resolved paths of the use and of the file as text.** The first two builds of point 16 did, with a list of cases, and each review found a case that it lacked and that lost a file. A path of a name where nothing is cannot be resolved, so each case needs its own rule.
- **Compare only the device and inode of the files.** At the recorded name of a held file nothing is there to compare.
- **Put a held file back first, as dpkg does, and then decide.** `planPrune` writes nothing, a link to the held name would break, and the name can be taken.
- **Only name a held file, and leave the deletion to a person.** The bytes are those of the record, and the first prune had decided to delete them, so the person would do by hand what the next prune does. Git and Bazel delete.
- **A kind of its own for a held file, in `PruneFile` or as an event.** The host would do nothing else with it: it is a recorded file, deleted or left, for the same reasons. The path shows that it is held.
- **Find a held file by its bytes, with the name `.prune-<uuid>`.** One with other bytes would belong to no record, so nothing could keep its record or say which stage left it.
- **Keep the old name in the held name, as npm does.** A name near the limit of the file system, 255 bytes, would get too long, and the file could never be pruned.
- **Write the held name in the lock before the rename.** It needs one more write of the lock for each file, and the folder says the same.
- **Hash the file again after the rename.** It would also see a write that puts the modification time back. But a large file would be under its temporary name for the whole hash, and a prune that is killed then would leave it there. The rename, the look and the deletion take no time that grows with the file.
- **Keep each file open from its decision to its deletion,** so that no file is read twice. A prune of many files would need as many open files as it deletes, and a process has a limit for them.
- **Keep the decisions of the first pass, and delete by them.** The host can change the disk at each event, and a link whose target the prune has deleted has to be decided from what is left. The second decision is the one that point 13 ties to the open file.
- **Go on past a file that cannot be decided, and report it at the end.** The prune would delete files while the disk gives errors. rsync skips its deletions then, to prevent "a massive deletion of files".
- **Let any other entry free a `retain` record.** The entry of a `delete` stage would then decide alone, and the next prune would delete paid work. No leader arbitrates between two owners: CloudFormation's import requires that the resource belongs to no other stack.
- **Follow the path of the recorded file as bytes too,** so that a file in a folder whose name is not UTF-8 can go. A prototype deleted a module that a declared stage imports: the run of that stage ends with `DiskNameError`, so the lock never has the import (probe on Linux with Node 26.15.0, 2026-12-25). Cargo splits it in the same way: its own dep-info files [hold bytes](https://raw.githubusercontent.com/rust-lang/cargo/master/crates/cargo-util/src/paths.rs), and `cargo package` [refuses such a name](https://raw.githubusercontent.com/rust-lang/cargo/master/src/ops/cargo_package/mod.rs).
- **Stop at the root when a link in an output folder leads out of it,** as the code of Nix does for a link to a folder outside its store. A link in the outside folder that leads back into the root would lose its file. A run lists that folder already.
- **A link uses only itself,** as for Ninja and `git clean`. This is right for what a deletion removes (point 13), and says nothing on what a stage reads.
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
  - A hard link is a name. A prune deletes the name in the root, and a name outside it keeps the data. When a stage that stays uses another name of the same file, the file stays as `used` under both: more stays than must.
- **"In use" depends on the numbers that the file system gives** (point 9).
  - When it gives 0 as a device or an inode, the number is unknown, as `fs.cp` of Node takes it. The prune ends with a `FileIdentityError` that names the path, before the first deletion, also when only a recorded file lies there, unless the number is first missing at the second look (see "A prune reads each file twice"). One case ends no prune: the way of a recorded link crosses such a disk to a file that this prune deleted. The prune then cannot tell which file it was, so the link stays as `modified`, while `planPrune` lists it as `delete`.
  - An inode number that a new file got from a deleted one can only keep a file, because the ways are read before the first deletion.
  - Two files with one number, which Microsoft does not rule out on ReFS, can only keep a file. A number that changes between two calls, as on some network disks and on FAT, can hide a use. A prune needs stable numbers.
- **A prune reads each file twice** when its bytes decide its fate. A file of 512 MiB that was in the cache of the system took 0.9 s in place of 0.45 s (Linux, Node 26.15.0, 2026-12-25). An error that first appears after that, at the second look, ends the prune too, and then the files before it are gone; the stage it was at keeps its records. The first event comes when every file is decided. A `signal` that aborts before that ends the prune at the next file.
- **A deletion that the system refuses ends the prune, and the files before it are gone,** such as `EACCES` for a file in a folder that the process may not write. The file was decided, and only the rename shows that it cannot go. It keeps its name and its record, and so does each file after it. A person gives the permission, and the next prune goes on.
- **A use that cannot be followed ends the prune with the error of the system,** `ELOOP`, `ENAMETOOLONG` or `EACCES`, before it deletes anything. A person repairs the link. That includes a recorded link of a `retain` stage, when the prune has a file of a `delete` stage to decide. A file that the prune decides is no use of its own stage, so such a link there ends nothing, and stays as `modified`. A file that a declared stage still records is a use, also when the prune decides a dropped output of that stage, so a loop of links there ends the prune before it deletes anything. When the folder of a recorded file cannot be followed, the prune cannot look for held files in it, and ends with the error before it deletes anything. A way that comes back to itself only through a held link is no loop on the disk: it ends there, and each file on it stays. A link that is only found in an output folder ends nothing when it cannot be followed: its way ends there, because no reader comes further.
- **A use through a name that is not UTF-8, on a disk that gives no inode number, ends the prune with a `DiskNameError`,** before it deletes anything. The `path` of a `FileIdentityError` is one that a host can open, and no string names a file there. Such a name comes from a program that writes another encoding, such as Latin-1, on Linux. When only the way of a recorded link to its deleted target goes there, the link stays as `modified`.
- **On a disk that ignores letter case, `planPrune` can list a recorded link as `delete` that `prune` leaves as `modified`.** It happens when the text of the link and the recorded name of its target differ in letter case, such as a link to `X` beside a recorded `o/x`. The prune deletes the target first, and then looks up what the link led to by the exact letters. Only a link that leads to nothing stays, with its record, and a person deletes it. This is the price of the exact match: where letter case counts, a match that ignores it would delete a link to another file.
- **A link that no stage declares or records is no use,** also when it leads to a held file, and neither is one that only a glob or an input folder of a declared stage finds (point 9). The file goes, and the link then leads to nothing. A link in an output folder of a declared stage is a use (#10853).
- **The output folder of an undeclared stage that stays does not keep what a link to a file in it leads to.** The lock records the files of the folder and not such a link, so the file can go.
- **An output folder with a link to the root, or to a folder above it, keeps every recorded file.**
- **A prune waits for the listing of each folder that a link in an output folder leads to,** also a large one outside the root. An abort of the `signal` counts only after it.
- **A prune that is killed between the rename and the deletion leaves a file `.prune-<uuid>-<hash>`.** The next prune of the stage deletes it (point 16). The `signal` never stops a prune there. When a stage that has the same path is declared by then, each prune lists the file as `used`, or as retained, until a person deletes it, or renames it to its recorded path when nothing is there. A program that reads the folder by itself, and not from `StageContext.inputs`, sees the file until then.
- **A file `.prune-<uuid>` with no hash is from a version before this change (#10207).** No prune lists it, a stage whose input is the folder reads it, and a person deletes it.
- **A prune after the upgrade can delete a link that an earlier version kept, until the stage that uses the link has run again.** It happens once, on Linux, when a stage imports through a recorded link a module whose name is not UTF-8, and a file whose name has U+FFFD in place of those bytes is beside it. The lock of the earlier version names that other file as the module, so the prune does not see that the stage uses the link. The user loses the link and no data: both files stay. The stage cannot run under this version until a person gives the module a UTF-8 name, because the run ends with `DiskNameError`.
- **A prune ends with `EACCES` when a folder of a recorded file refuses its listing,** such as one of mode 0311, also when the stage is not a target. It could hold a file that no prune would name, so nothing is deleted and each record stays. A run of a stage that dropped an output there ends normally, and keeps the record, also when it may not enter the folder at all.
- **A prune ends with the error of the file system when it cannot give a name back or finish a deletion,** because the path changed again. The held file keeps its `.prune-…` name, which the message has, and the lock keeps the record, so the next prune lists the file. When the folder was a link out of the root at the rename and is a folder again before the name is given back, the held file is an outside file: it stays under its `.prune-…` name in the folder that the link led to, with its bytes, and the message has a path in the root where nothing is. For a file that changed after the prune read it, two systems always give this error: a file system without hard links, and Linux with `fs.protected_hardlinks=1` when the file is of another user and the prune may not write it (`link` fails with `EPERM`).
- **A prune ends with `EAGAIN` when another program holds a write lease on a recorded output,** because it opens the file without waiting: the record stays, and a later prune reads the file. Nothing is deleted when the lease is there at the first look.
- **Each host adds a policy to each stage, and its lock of format 1 or 2 is refused.** The refusal runs no stage, so it pays for nothing. The other fields are those of format 2, so a host can convert its committed lock once, by an edit that adds the policy and an empty `formerOutputs` to each entry and sets the version, when each package in it has a `sha256:` value. A lock of format 1 records packages by version, so the host first lets 0.8.754, which reads format 1 and writes format 2, convert it; the README has the steps, and says when they save nothing. A host that deletes the lock instead runs its stages again.
- **An operator can read files ahead of the host.** `filter()` of Node asks for the next event before the host takes the last one, and a prune deletes a file to give its event, so it can delete every remaining file. A host that decides at each file whether to go on uses `for await`, or the `signal`.
- **A `retain` stage that is renamed to a `delete` stage keeps its old entry** until a person deletes the file and names the old stage.
- **A file that stays as `outside` keeps its record.** The record goes at the first prune after the link, or the file, is gone.
- **A link stays when the prune that deleted its target stopped before the link, or while it held the link.** The next prune cannot read its bytes, so the link is `modified`, under its own name or its held one, and keeps its record. A person deletes it. When the target is still held, the next prune deletes both, unless it comes to the link first.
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
- Temporary names, Git 2.51.0: `prune_tmp_file`, `prune_cruft` and `remove_temporary_files` in [`builtin/prune.c`](https://github.com/git/git/blob/v2.51.0/builtin/prune.c#L31-L153). Bazel 8.0.0: "Delete stale trash from a previous server instance" in [`SandboxModule.java`](https://github.com/bazelbuild/bazel/blob/8.0.0/src/main/java/com/google/devtools/build/lib/sandbox/SandboxModule.java#L245-L250). Ninja 1.13.2: `BuildLog::Recompact` in [`src/build_log.cc`](https://github.com/ninja-build/ninja/blob/v1.13.2/src/build_log.cc#L340-L346). DVC 3.67.1: `default_ignore_patterns` in [`dvc/ignore.py`](https://github.com/iterative/dvc/blob/3.67.1/dvc/ignore.py#L267-L272). Read on 2026-12-25.
- The order of deciding and deleting, read on 2026-12-25. Git 2.51.0: `cmd_clean` in [`builtin/clean.c`](https://github.com/git/git/blob/v2.51.0/builtin/clean.c#L1029-L1094) fills `del_list`, with `die_errno("Cannot lstat '%s'")`, before the loop that calls `unlink`. That loop looks each file up again, and warns and goes on when a deletion fails. rsync 3.4.1: "IO error encountered -- skipping file deletion" in [`generator.c`](https://github.com/RsyncProject/rsync/blob/v3.4.1/generator.c#L291-L299), and `--delete` in [`rsync.1.md`](https://github.com/RsyncProject/rsync/blob/v3.4.1/rsync.1.md): "This is to prevent temporary filesystem failures (such as NFS errors) on the sending side from causing a massive deletion of files on the destination". [find(1)](https://man7.org/linux/man-pages/man1/find.1.html): `-delete` is an action of the walk, and a failed one gives a message.
- A probe on Linux 6.18 with Node 26.15.0, 2026-12-25: `open`, `stat` and `realpath` of a link give each of the five codes of path_resolution(7), while `lstat` and `readlink` read the link. `open` also gives `EACCES` for the mode of the file, where `stat` succeeds. `realpath` gives `ENAMETOOLONG` for a file that `open` reads, when its real path is longer than 4096 bytes.
- Git 2.51.0: [`git rm`](https://git-scm.com/docs/git-rm), "The files being removed have to be identical to the tip of the branch", with `-f` and `--dry-run`.
- Identity: coreutils, the use of `same_nameat` in [`copy.c`](https://github.com/coreutils/coreutils/blob/e4d4d72b1321229ee84abace1f8fb688e5d915ae/src/copy.c#L1253-L1288), and `same_nameat` of gnulib in [`same.c`](https://github.com/coreutils/gnulib/blob/8682727b796eb810e023bcdbe9a92f3ae6089952/lib/same.c#L68-L148). dpkg: the `.dpkg-tmp` file in [`archives.c`](https://github.com/guillemj/dpkg/blob/9de48334a37eeacd0a6a3aba7afa0e34a001869a/src/main/archives.c#L838-L873). Node: `areIdentical` in [`cp.js`](https://github.com/nodejs/node/blob/v26.15.0/lib/internal/fs/cp/cp.js#L125-L128). Microsoft: [the file index](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/ns-fileapi-by_handle_file_information). Read on 2026-12-25.
- A probe on Linux 6.18 with Node 26.15.0, 2026-12-25, on a `tmpfs` that ignores letter case: it takes `X` and `x`, both Unicode forms of `é`, `ß` and `SS`, and a name with and without a zero-width joiner for one name each, and so does the comparison of point 9. macOS and Windows were not probed.
- Links in an output, read on 2026-12-25. Nix 2.24.0: [`gc.cc`](https://raw.githubusercontent.com/NixOS/nix/2.24.0/src/libstore/gc.cc) lines 214-257. Bazel 8.0.0: [`TreeArtifactValue.java`](https://raw.githubusercontent.com/bazelbuild/bazel/8.0.0/src/main/java/com/google/devtools/build/lib/skyframe/TreeArtifactValue.java) lines 493-497 and 554-585. Gradle 9.9.4: [`DirectorySnapshotter.java`](https://raw.githubusercontent.com/gradle/gradle/v9.9.4/platforms/core-execution/snapshots/src/main/java/org/gradle/internal/snapshot/impl/DirectorySnapshotter.java) lines 105, 391 and 416. Nx, commit 1678f26: `file_ops.rs` lines 101-104. Turborepo, commit ed7da3b: `create.rs` lines 578-581.
- [CDK `RemovalPolicy`](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.RemovalPolicy.html), [CloudFormation `DeletionPolicy`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html), [CloudFormation `UpdateReplacePolicy`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-updatereplacepolicy.html), [Kubernetes reclaim policies](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#reclaiming), [Terraform, a resource removed from the configuration](https://developer.hashicorp.com/terraform/language/resources/destroy), [Terraform `prevent_destroy`](https://developer.hashicorp.com/terraform/language/block/resource) and its [`removed` block](https://developer.hashicorp.com/terraform/language/block/removed).

The tests, through `Pipeline`, in `src/prune.test.ts`, and seven of `src/found.ts` in `src/found.test.ts`:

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
- a file that a killed prune held is listed and deleted by the next one, also when that one is killed too;
- a held file, and a folder with a held name, is no input and no output of any stage;
- a held file whose folder is outside the root by now, behind a link, stays as `outside` with its record;
- a held file with other bytes, and a folder with a held name, stays as `modified` with its record until a person deletes it;
- a dropped output that a killed prune held keeps its record when its stage runs;
- a held file of a stage that is a `retain` stage by now stays with its record;
- a held file stays as `used` when a `retain` stage records its path, declared or not;
- a held file stays as `used` when a use reaches it: through a link to its recorded name, relative, absolute, or through a linked folder and then up; through a link to its held name, as an input or an output, declared or recorded; through a hard link; through an output folder; and by its recorded name in other letter case;
- an input that led through a held link uses the link and the file that it leads to, and a way that comes back to itself through a held link ends;
- an input that led through a held link of a stage that is no target uses the file of the target that the link leads to;
- a loop of links in a use, a name in it that is too long, a use in a folder that the process may not enter, and a disk with no inode numbers each end a prune before it deletes anything;
- on Linux only: a file, recorded or held, stays as `used` when an input leads to it through a name that is not UTF-8, and each other file goes; so does a file that a declared output, or a recorded output of an undeclared `retain` stage, leads to in that way;
- on Linux only: a recorded link whose text is not UTF-8 goes with its deleted target, and stays as `modified` when its way crosses a folder with such a name and no inode number;
- on Linux only: a name that is not UTF-8 does not count as the decoded one: a use through it does not keep the file with the decoded name, and a link to it stays when that file is deleted;
- on Linux only: a recorded module in a folder whose name is not UTF-8 stays as `modified` while a declared stage imports it;
- on Linux only: a recorded file, or a held one, in a folder whose name is not UTF-8 stays as `modified`, and the file of a folder with the decoded name stays;
- on Linux only: a run ends at a stage that imports, through a recorded link, a module whose name is not UTF-8, and records no entry of it;
- a held file whose path a stage has with a lone surrogate is used;
- a held file whose path was recorded with a lone surrogate is `used` by a declared stage that has the output U+FFFD, when another file has that name by now;
- a use whose folder does not exist keeps no file, two held files that had one name are decided alike, and a person's file with the form of a held name stays unlisted;
- a recorded link to a file that a declared stage reads is used, and a recorded link goes with its deleted target, also when its text goes through a linked folder and then up;
- on Linux only: a way goes on through a link to a name in other letter case, a link stays when only a file in other letter case was deleted, and a hard link to a recorded link uses it;
- a held file of a stage that is declared again, or whose path another stage took, is listed at each prune;
- a recorded link to a held file goes with it;
- a file that a declared stage still records stays while a dropped output of that stage is pruned;
- a file that a declared stage still records and that is a loop of links by now ends a prune of a dropped output of that stage before it deletes anything;
- a folder that refuses its listing ends a prune before it deletes anything, and a run in it is recorded;
- a link that leads to nothing, leads to a folder, is in a loop of links, goes through a file, has a name that is too long, or goes into a folder that the process may not enter keeps the entry of a `retain` stage that a prune names, is a former output when its stage drops it, and stays as `modified` for a `delete` stage while the files before and after it go;
- a recorded link stays with its record, under each policy, when a folder replaces the recorded file that it leads to;
- a recorded link to a folder is `used` when a declared stage has it as an output, or has the folder that it is in as an output;
- a file that the output folder of a declared stage reaches through a link is `used` before the stage has run: a relative and an absolute text, a link two folders below, a link to the folder of the file, and a link in a folder that a link leads to, inside the root and outside it; another recorded file goes;
- a declared stage that made such a link is up to date after the prune, and the link still reads;
- on Linux only: the same through a link in a folder whose name is not UTF-8;
- a recorded link to a folder is `used` when a use goes through it: an output, an input path, an output that is not there yet, a chain of two links, a link in an output folder, and a former output whose stage made it a link to its new folder;
- on Linux only: the same for an input path, also after an input through the folder beside it whose name is not UTF-8 and reads alike;
- a link that an output goes through uses no other file of the folder that it leads to, and no other link to that folder;
- a recorded link to a file goes, also when a declared output has it in the place of a folder;
- a loop of links, and two links to the folder itself, in an output folder end no prune and keep no other file;
- an output folder with a link above the root uses each recorded file, and the prune lists nothing there;
- a folder behind a link in an output folder that may not be listed ends the prune before it deletes anything;
- a held file stays as `used` when a link in an output folder leads to its recorded path, and so does the file that a held link leads to, also after a held link that nobody can follow;
- a file at the end of a chain of 45 links from an output folder is `used`, also when the system refuses the chain;
- on Linux only: a file that a link in a folder leads to is `used` by the second stage whose output leads to that folder, when the path that the prune joins is too long on the way of the first;
- a link in an input folder uses nothing;
- a recorded link to a device stays with its record, under each policy, and is `outside` for a `delete` stage;
- a recorded file in a folder that lists its names and may not be entered stays with its record, under each policy;
- on Linux only: a recorded link to an outside file whose real path is longer than the system gives stays as `modified`;
- a file of a later stage that may not be read, and one on a disk with no inode numbers, end a prune before it deletes anything;
- a signal that is aborted before the start ends a prune before it reads a file, and one that aborts while the prune decides its files ends it at the next file;
- a recorded link whose way to its deleted target crosses a disk with no inode numbers stays as `modified`;
- a folder at a held name keeps the entry, under each policy;
- a folder at a recorded path counts as absent under each policy, on Linux also in a folder whose name is not UTF-8;
- a file that a link to a loop of links replaces once it is decided stays as `modified`;
- a recorded file that is a loop of links by now stays as `modified`, also under a held name, while the files before and after it go, and is `used` in an output folder of a declared stage;
- a run whose dropped output is in a folder that is a loop of links, or that it may not enter, is recorded;
- `find` and `remove`: a file that is replaced, edited in place, or replaced by a link to other bytes between its read and its deletion stays with its new bytes;
- `find`: a folder at the path, which is no link, is not found;
- `find`: a look at a named pipe, or at a link to one, takes no message of a program that waits to write there;
- `find`: a named pipe that takes the place of a file between the look and the open is not found, and the open waits for no writer;
- `find`: a file that is gone at the open and back after it, and a link that a file replaces before its text is read, are not found, so the prune decides again (#10883);
- `removeIf`: a folder that becomes a link out of the root between the check and the deletion costs no outside file;
- `DanglingLink`, on Linux only: a link that replaced the one that was read stays with its own bytes, also when both texts read alike as a string.

The tests of `Pipeline` change the path once the prune has read the bytes that it decides the file by, which the access time of the file tells them. Those of `find` and `remove` change it after the decision, except those that change the path inside the look: they do it in a process that replaces its own `open` or `readlink`. The test of `Pipeline` that deletes a recorded link also runs in such a process, and deletes the link just before the `rename` of the prune: until 2026-12-30 it waited for the last look at the link, which that rename follows at once, and it lost that race in CI (run 52816227024). So no test is a race. Each rule of the change of 2026-12-24 has a mutant that at least one of these tests kills. A prune that checks the path and then deletes by path, with no rename, fails only when the folder is swapped after the check, where a prune asks its host nothing. `removeIf` takes the check as a function, so its test swaps the folder there and replaces no function of Node; `src/found.ts` exports it for that test, and the package does not. One mutant has no test here: giving a symbolic link its name back with `link` differs only on macOS.
