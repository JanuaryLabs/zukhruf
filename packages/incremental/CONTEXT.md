# Incremental

Stages that make files from files, run again only when what they used changed. The words are DVC's where DVC has one, and Gradle's or Bazel's where DVC has none. The words below have one meaning each in the documents of this package.

## Language

### The pipeline

**Pipeline**:
A checked list of stages under one root, with one lock. A `Pipeline` with a cycle, a name used twice or two writers of one path cannot exist: its constructor refuses the list. DVC uses the word for the stages of one `dvc.yaml`.
_Avoid_: Workflow, DAG (the graph is a part of the pipeline), build

**Stage**:
One unit of work: a name, its inputs, its outputs, its definition, its code and the function that runs it. DVC's word. go-task, doit and Gradle say "task"; Make, MSBuild and Bazel say "target".
_Avoid_: Task (a promise, a test of `node:test`, a job of a scheduler), target (a selected stage), step (a line of a plan), job

**Input**:
A file, a folder or a glob under the root that a stage reads. A folder holds every file under it. A glob with no match is a valid, empty input. Gradle and MSBuild say "inputs"; DVC says "deps"; go-task says "sources"; doit says "file_dep".
_Avoid_: Dependency, dep (a stage depends on another stage through a file), source

**Output**:
A file or a folder under the root that a stage writes, and that exists after its run. Gradle and MSBuild say "outputs"; DVC says "outs"; go-task says "generates"; doit and Make say "targets". A stage that reads its own earlier outputs does not declare them as inputs: DVC calls such an output `persist`.
_Avoid_: Artifact, product, target

**Definition**:
The JSON value of the settings that change a stage's result beyond its files, such as a model name or a depth. Its sha256 over canonical JSON is in the lock. DVC's `cmd` holds the same role.
_Avoid_: Config, params (DVC's params file is a kind of input), options

**Code identity**:
What the code of a stage is: the content of each own module of the static import closure of its entry modules, and the installed bytes of each package that the closure reaches and of each package under it in the installed tree, by name. Not the runtime: a stage that depends on it puts it in its definition. Gradle hashes the classpath of a task's actions; Nx and Turborepo hash files and lockfile entries.
_Avoid_: Code hash, version, commit (an uncommitted edit does not change a commit)

**Root**:
The folder that every path of the pipeline is relative to.
_Avoid_: Workspace, cwd

### The record

**Lock**:
The JSON file that records, for each stage, what its last successful run used and made: the hash of its definition, its modules, its packages, its inputs and its outputs, with its removal policy and its former outputs. Its path is an input of the pipeline. The host commits it to git. DVC's `dvc.lock`; go-task keeps `.task/`, doit `.doit.db`.
_Avoid_: Cache (it restores nothing), state, manifest, database

**File lock**:
The lock of `@zukhruf/fs` on `<lock>.lock`, which one run or prune holds at a time. It is not the lock.
_Avoid_: Mutex, lock (the record)

**Fingerprint**:
The sha256 of a file's content, of a definition's canonical JSON, of a module, or of a package's installed bytes. A package's version is not its fingerprint: a reason names it for people. The fingerprint of a stage is the sha256 of the canonical JSON of its definition, modules, packages and inputs as its lock entry records them; its run gets it to key partial progress (DVC keys its run-cache so). A stage with untracked code has none.
_Avoid_: Checksum, digest, hash (when the role is meant), mtime

### The status

**Up to date**:
A stage whose lock entry matches what it uses now: the same definition, code identity, inputs and outputs. Gradle's and MSBuild's word.
_Avoid_: Fresh, cached, clean, unchanged

**Stale**:
A stage that is not up to date. It has at least one reason. DVC says "changed"; Make says "out of date".
_Avoid_: Dirty, invalid, changed, outdated

**Reason**:
One fact that makes a stage stale, such as an input that was modified or a package with other installed bytes. A stale stage reports every reason, as `dvc status` does.
_Avoid_: Cause (the cause of an error), diff

**Untracked code**:
Code whose closure the package cannot know: an `import()` of an expression, a code module that is not there, a specifier that does not resolve, a URL that is not a file, a module that Node runs as CommonJS, a call that requires. A stage with untracked code is stale at every call. Gradle's `doNotTrackState`, wireit's "not fully tracked".
_Avoid_: Dynamic code, unknown

### Removal

**Removal policy**:
What happens to a stage's outputs when they are no longer declared: `delete` when they are free to make again, `retain` when they are not. The AWS CDK's term (`RemovalPolicy`); the values are those of CloudFormation's `DeletionPolicy`. A prune applies it; a run never does.
_Avoid_: Deletion policy, persist (DVC's flag for a run), keep

**Undeclared stage**:
A stage that has an entry in the lock and is not in the pipeline's list. A run keeps its entry, so it is up to date when it is declared again and nothing it uses changed.
_Avoid_: Orphan, dead stage, removed stage (a stage that is out of the list only for now is undeclared too)

**Former output**:
A file that a stage wrote in an earlier run and that its last run no longer lists as an output. The lock records it while it is on the disk, also as a link that leads to nothing, leads to a folder or cannot be followed. The term is this package's own: no leader names it.
_Avoid_: Stale output (a stage is stale, a file is not), old output, leftover

**Prune**:
To delete what the lock records and no stage declares, under each stage's removal policy, when the host asks. `npm prune` and `tar_prune` of targets use the word; Ninja says `cleandead`.
_Avoid_: Clean (it would delete declared outputs too), garbage collection, purge

**Held file**:
A file that a prune renamed to `.prune-<uuid>-<hash>` in its own folder, to look at it once more before the deletion. A killed prune leaves it, and the next prune decides it as the recorded file that it was. No stage reads it as an input or an output.
_Avoid_: Temporary file, trash, leftover

**In use**:
Said of a file that the way of a use meets, so a prune leaves it. A use is a path that a stage which stays needs: an output, an input path, a module, or a file that its entry records. The way is each name, each link and each file that the disk meets when it follows that path, also through a held file, and for an output folder when it follows any path in it.
_Avoid_: Referenced, reachable, live

**Prunable stage**:
An undeclared stage, or a declared one whose entry records a file that it no longer declares, or a held file. A target of a prune names one.
_Avoid_: Prune candidate

**Forget**:
To drop a stage's entry from the lock. A prune forgets an undeclared stage when each of its files is deleted, absent, or an output in another entry. For a `retain` stage, that other entry must be of a `retain` stage too, and a target must name the stage.
_Avoid_: Remove (the host removes a stage from its list), untrack

### Selection and running

**Target**:
A stage that a call names by its name: a declared stage for a plan or a run, a prunable one for a prune. Make's and MSBuild's word for the thing to make.
_Avoid_: Goal, entry

**Selection**:
The targets and the automatic stages upstream of them; with no targets, every automatic stage.
_Avoid_: Filter, scope

**Automatic stage**:
A stage with the trigger `automatic`: it runs when it is stale and selected.
_Avoid_: Normal stage, auto

**Manual stage**:
A stage with the trigger `manual`: it runs only as a target. When it is not a target, its outputs are read as they are, and its upstream is not selected through it. Bazel's `tags = ["manual"]` keeps a target out of wildcard builds; DVC's frozen stage has its outputs read as they are.
_Avoid_: Frozen (DVC's frozen stage never runs, even as a target), paid stage, by-hand stage

**Plan**:
The steps of a selection in run order, each `skip`, `run` or `hold`, read from the lock and the files with nothing run and nothing written. `dvc status`, `make -n` and `task --dry` give the same.
_Avoid_: Dry run (the call that gives a plan), schedule

**Hold**:
The step of a plan for a manual stage that is not a target: it is shown with its status, and it never runs.
_Avoid_: Skip (a skipped stage is up to date), frozen

**Run event**:
One item of the stream that a run gives: `skip`, `start`, `done` or `cutoff`, and under the failure policy `keep-going` also `failed` or `upstream-failed`.
_Avoid_: Log, message, progress line

**Failure policy**:
What a run does after a stage failed: `stop` starts no other stage, and `keep-going` runs each stage that has no failed stage upstream. The host chooses it for one run. Kubernetes has a `failurePolicy` for an admission webhook; the value is Make's `--keep-going`.
_Avoid_: Bail (Nx's flag for `stop`), fail fast, error mode

**Failed stage**:
A stage that threw, or did not write a declared output. A stage that finished is not failed, also when the host counts its result as incomplete.
_Avoid_: Broken stage, errored stage

**Upstream-failed**:
A stage that a run did not start because a stage upstream of it failed. Airflow's `upstream_failed`. Its files are those of an earlier run, or are not there.
_Avoid_: Skipped (a skipped stage is up to date), blocked, cancelled

**Early cutoff**:
An upstream stage ran and wrote the same bytes, so a stage downstream stays up to date and does not run. The term is from Mokhov, Mitchell and Peyton Jones, "Build Systems à la Carte" (2018). Bazel gets it from action keys made of input digests; Nx and Turborepo do not have it.
_Avoid_: Short circuit, memo hit
