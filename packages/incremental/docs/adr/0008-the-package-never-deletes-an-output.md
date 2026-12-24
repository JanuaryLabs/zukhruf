# The package never deletes an output

Superseded in part on 2026-12-24 (#10035) for the outputs that no stage declares any more: those of a removed stage, and those that a declared stage no longer lists. `Pipeline.prune` deletes them, under the removal policy of their stage, and only when the host calls it. A run still deletes nothing ([ADR 0013](./0013-a-prune-deletes-the-outputs-of-undeclared-stages-only-when-the-host-asks.md)).

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

Decision-makers: the zukhruf session of #7756, from the leaders below.

DVC deletes a stage's outputs before it runs the stage, unless an output is `persist`. A judge that adds to its folder of judgments needs its earlier files, and a deletion would throw away paid work.

## Decision

- The package never deletes an output, before or after a run. The stage owns its files.
- A stage that must start empty deletes its own files.

## Considered Options

- **Delete before a run, with `persist` to keep one (DVC).** A second shape for every output, and paid work lost by a missing flag.

## Consequences

- A stale file that a stage no longer writes stays on the disk. The output fingerprints still see an edit or a deletion of a declared output.

## Confirmation

- doit, go-task and Make never delete targets before a run. DVC's `remove_outs` skips a `persist` output (`dvc/stage/__init__.py` lines 376-379, DVC 3.67.1).
- The test to write: a stage that reads its own earlier outputs finds them after a second run.
