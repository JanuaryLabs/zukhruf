# The order of the stages comes from their files only

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

Changed 2026-12-10, when the order was built: a glob overlaps an output when the output is inside the glob's literal base (its leading folders with no pattern character), or is a folder that holds that base. `path.matchesGlob` is not called: each path it accepts is inside the base, so it adds no edge, and a test could not tell it was there. An output that the glob or its `exclude` would skip still orders its reader, which errs on the safe side (an extra order, never a missing one).

Decision-makers: the zukhruf session of #7756, from the leaders below.

A stage that reads a file must run after the stage that writes it. Some tools also take an order by name (doit's `task_dep`, go-task's `deps`). Two sources of order can disagree: a name says A before B while no file goes from A to B, or a file goes from B to A.

## Decision

- A stage runs after each stage whose output overlaps one of its inputs. No `dependsOn`.
- Two paths overlap when one is the other, or one is inside the other, both ways, as DVC's trie does. A glob overlaps an output when `path.matchesGlob` accepts the output's path, or the output is inside the glob's literal base.
- Stages with no file between them keep the order of the list.
- An output is a file or a folder, never a glob: the overlap of two globs cannot be decided from their paths.

## Considered Options

- **Order by name beside files (doit `task_dep`, go-task `deps`, Gradle `dependsOn`).** Two sources of order that can disagree. A relation with no file between the stages is not a relation of this package.
- **Glob outputs (go-task `generates`).** Overlap of two globs is not decidable by prefix. Later, on a need.

## Consequences

- A host whose stage must follow another without a file declares the file that links them.
- A folder output, such as a judgments folder, orders each reader of a file in it and each glob reader under it.

## Confirmation

- DVC adds an edge from a stage to each stage whose out is a prefix of a dep or inside it (`dvc/repo/graph.py` lines 141-151, DVC 3.67.1). Make orders by file prerequisites.
- The tests to write: B reads A's output and A runs first; independent stages keep list order; a folder output orders a reader of a file inside it, and a glob reader.
