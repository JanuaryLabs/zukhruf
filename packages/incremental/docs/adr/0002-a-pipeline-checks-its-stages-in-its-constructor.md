# A pipeline checks its stages in its constructor

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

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
