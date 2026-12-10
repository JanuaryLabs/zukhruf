# Every cycle is refused, and a manual stage runs only as a target

Status: Accepted 2026-12-10 (backlog #7756): Ezz gave the go on the API with its name.

Decision-makers: the zukhruf session of #7756, from the leaders below. Ezz decided the context on 2026-12-10: retrieval-eval has no fill stage (retrieval-eval 69d6304), so no stage writes the filled qrels that the judge read.

Some stages cost money or need a person, such as a judge that sends pairs to a paid model. They must not run because a stage downstream was asked for. A first draft let a loop pass through such a stage: the judge read `filled.json`, which a fill stage wrote from the judgments. With no fill stage, the judge finds its holes from the answer key and its own judgments folder, which are its outputs. No loop is left.

## Decision

- Every cycle is refused by the constructor with `InvalidPipelineError`, also one through a manual stage, and also a stage that reads its own output. DVC, doit, go-task, Gradle, Bazel, Nx, Turborepo and wireit refuse a cycle; Make drops the edge with a warning.
- A manual stage runs only as a target, after its automatic upstream. When it is upstream of a target and not a target, it does not run: its outputs are read as they are, and its upstream is not selected through it. A plan shows it as `hold`, with its status.
- A manual stage's edges order the stages as any other edges do. The graph has no edge that orders nothing.
- A stage that reads its own earlier outputs does not declare them as inputs. Their output fingerprints make it stale when one is edited or deleted, as DVC's `persist` output stays in place for its stage to update.

## Considered Options

- **A loop through a manual stage, whose outputs order nothing.** No leader allows a loop, and the only loop came from the fill stage, which is gone.
- **Bazel's `manual` as it is: built when a dependency needs it.** A reader would start the paid judge.
- **DVC's frozen stage.** It never runs, even as a target, so a judge could not run at all.

## Consequences

- `GraphEdge` has no `orders` field.
- retrieval-eval changes the recipe's R4 sentence, which said DVC drops a frozen stage's edges so a loop is allowed, and the judge's inputs (host work, #7756).

## Confirmation

- DVC 3.67.1 drops a frozen stage's dependency edges (`dvc/repo/reproduce.py` lines 56-62), but only after `build_graph` ran `check_acyclic` on the full graph (`dvc/repo/graph.py` line 152). The edges include a stage's edge to itself (line 151). So DVC refuses a loop through a frozen stage with `CyclicGraphError`.
- DVC keeps an output with `persist` in place before a run (`dvc/stage/__init__.py` lines 376-379).
- Bazel: `tags = ["manual"]` keeps a target out of wildcard builds ([common definitions](https://bazel.build/reference/be/common-definitions#common.tags)).
- The tests to write: a manual stage never runs as upstream; as a target its automatic upstream runs first; without a selection it is `hold`; a loop through a manual stage throws `InvalidPipelineError` and no stage runs; a stage that reads its own earlier outputs is stale when one of them is edited or deleted.
