# A pipeline checks its stages in its constructor

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

Changed 2026-12-25 (#10616): when a folder on the working path has a name that is not UTF-8, the constructor also refuses a root that is the outermost such folder or lies under it. It throws `DiskNameError`, whose `shown` is that folder, the one to rename, or the old working path when a folder on it was renamed while the process runs: then start the process again. Before, the pipeline worked on another folder, the one with U+FFFD in place of the bytes, and a prune deleted the recorded files there.

- **The outermost such folder, and not the working folder.** From `sub` in such a folder, the roots `..` and `../plain` do not lie in the working folder, and they lead to the other folder as `.` does.
- **What it reads.** A root with no U+FFFD is accepted as it is. For one that is at or under the first folder of `process.cwd()` with U+FFFD in its name, the constructor asks the system for the working path as bytes (`realpathSync.native` with the encoding `buffer`), which say if the character is real. It opens no file and writes nothing, so "with no I/O" below now has this one exception.
- **A root that the host resolved itself is refused too,** such as `resolve('.')`: the string is wrong before the package gets it. An absolute root elsewhere is accepted, also when its name really has the character U+FFFD.
- **The cost: an absolute root that really is the other folder, or lies under it, is refused too.** Its string is equal to that of a root that was resolved from the working path, so the package cannot tell them apart. To refuse is the safe side, since a prune of the wrong folder deletes files. The host then runs in a folder whose path is UTF-8.
- **A working folder that was deleted.** When Node can no longer give its path, no path was resolved from it, and an absolute root is accepted. When Node still has the string, and the root is at or under its first folder with U+FFFD, the constructor throws the `ENOENT` of the system.
- **A working folder that was renamed.** Node keeps the string of the old name. When the bytes do not decode to that string, the root is refused, since it was resolved from a name that is no longer there.
- **Not covered: a root that was decoded elsewhere,** such as a command-line argument that names a folder whose name is not UTF-8, or a `resolve('.')` from before a `process.chdir`. The process does not run below that folder, so no byte says that the string is wrong.
- **Rejected: to compare the device and inode of the root with those of the resolved path.** For `resolve('.')`, which capricious passes, both are the other folder.

Changed 2026-12-18 (#9200): the constructor no longer takes the export conditions; the package reads those of the running process ([ADR 0005](./0005-a-stage-is-stale-when-a-content-fingerprint-of-what-it-used-changed.md), "Changed").

Decision-makers: the zukhruf session of #7756, from the leaders below.

A list of stages can be wrong: a name used twice, two stages that write one path, an output inside another output, a path outside the root, a cycle. Free functions such as `plan(stages)` and `run(stages)` would take any list, and each call would check it again. A wrong list would then be a value that the program can hold.

## Decision

- `Pipeline` is a class. Its constructor takes the root, the lock path, the export conditions and the stages, checks the list, and builds the graph, with no I/O. It throws `InvalidPipelineError` with every problem at once. A `Pipeline` with a wrong list cannot exist (parse, don't validate; Evans's Aggregate guards its invariants).
- The class holds data, not collaborators: no store, no hasher and no logger is injected. Each kind of fingerprint (definition, code, files) is a private Strategy; no extension point exists until a second kind of source does.
- The sort is Kahn's algorithm, ties in list order, with no dependency.
- `Stage` is a union of `AutomaticStage` and `ManualStage`, and `code` is a non-empty tuple, so a stage with no code cannot be written.
- The lock is a path option, not an object that the host opens and passes. No static factory.

## Considered Options

- **Free functions `plan(stages)`, `run(stages)`, `dag(stages)`.** A wrong list is representable, and every call checks it again.
- **A `Lock` class that the host opens with `static open()` and gives the stages to.** The lock alone is what ADR 0001 rejects, and a static factory is against the house rule (#6278).
- **`toposort` or `@dagrejs/graphlib` for the sort.** A dependency for a sort of a few lines; neither knows files.

## Consequences

- The host builds one `Pipeline` for each root and lock, and reuses it for `graph`, `plan` and `run`.
- Two evaluations that give two stages one name fail at the constructor, not at a run.

## Confirmation

- DVC keeps a checked `Repo` and builds its graph once, raising `OutputDuplicationError`, `OverlappingOutputPathsError` and `CyclicGraphError` (`dvc/repo/graph.py` lines 112-152, DVC 3.67.1). doit keeps `DoitMain`.
- The tests to write: `InvalidPipelineError` lists all problems of one list (a duplicate name, two writers, nested outputs, a path with `..`, an absolute path), and no stage runs.
