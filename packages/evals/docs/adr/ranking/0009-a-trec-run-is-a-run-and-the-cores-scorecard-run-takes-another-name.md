# A TREC run is a Run, and the core's scorecard Run takes another name

Amended on 2026-12-27 (#11495): `new Run` also refuses a query id or a document id that is the empty string, with a `RangeError`. An id with white space is still an id, which `TrecRun.stringify` refuses to write ([ranking ADR 0029](./0029-an-id-is-never-the-empty-string.md)).

Superseded in part on 2026-12-14 (#8269) for the run with no query. `new Run(new Map(), { name })` is a run that answered no query, as pytrec_eval and trec_eval score an empty run and `RelevanceEvaluator` scores a judged query that a run lacks 0 ([ranking ADR 0016](./0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md), decision 3): a system that finds no document for any query has a run that scores 0, not an error. A TREC file of that run has no line and so no name, so the caller names the run it reads, as ranx's `Run.from_file(path, name=...)` does: `new TrecRun().parse(text, { name })`, and a line whose name is another is a `RangeError`. A `Run` can still be written to a TREC file and read back the same, given its name. The other refusals of the constructor stay.

Amended 2026-12-25 (#10865): a refusal of what a file holds is a `RefusedDataError`; the checks of an argument keep their class.

Superseded in part on 2026-12-11 (#7891) for the API shape: `Run.fromTrec` and `toTrec` become `new TrecRun().parse(text)` and `stringify(run)`. A TREC run is still a `Run` ([ranking ADR 0013](./0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)).

Status: Accepted 2026-12-10 by Ezz ("Build it", backlog #7501).

Decision-makers: Ezz, on the rename ("rename @zukhruf/evals' Run (scorecards); 'run' means the TREC run (a system's ranked results), the standard term", #7501, 2026-12-07); the zukhruf session 0271221c, on the shape of the class, from the leaders below. Ezz named the scorecard class `Experiment` on 2026-12-10 (#7501).

TREC, trec_eval, ir_measures and ranx call one system's ranked documents for each query a **run**. ranx's class is `Run`, with a `name` (`ranx/data_structures/run.py:47`, `:71`). trec_eval calls the name `run_id` (`get_trec_results.c:17-31`). ir_measures calls one line a `ScoredDoc(query_id, doc_id, score)` (`util.py:16-25`).

The core of `@zukhruf/evals` exports `Run` today (`src/scoring/run.ts:14`, `src/index.ts:18`): the scorecards of one model on many tests, which `Bootstrap`, `PairedComparison` (named `PairedBootstrap` until 0.8.431) and `ManyToOneVerdicts` read. The first draft of this ADR kept that `Run` and named the TREC run `Rankings`. Ezz ruled the other way on 2026-12-07: the scorecard class takes another name, and `Run` means the TREC run.

## Decision

1. The class of a TREC run is `Run`, in `@zukhruf/evals/ranking`. It holds the scored documents of each query and the run's `name`, as ranx's `Run` does.
2. The core's scorecard `Run` takes a new name before `./ranking` exports its `Run`. This is step 0 of the order of work. The new name is `Experiment`, Ezz's call on 2026-12-10, and 6a3e2ee4 made the rename.
3. The rename takes every use with it, with no alias: `IdentifiedRun.run`, `RunLog#run()`, `runTests`, `runUnits` and the 16 source files, tests aside, that name the class (`grep -rlw Run src`, 2026-12-10), the README and the ADRs.
4. `RunLog`, `RunInfo` and `RunPair` keep their names. A run log is the record of one system's answers to a set of tests, which is a run in the TREC sense too.
5. The type of one scored document is `ScoredDocument`, `{ id, score }`, after ir_measures' `ScoredDoc`.

```ts
class Run {
  constructor(
    documents: ReadonlyMap<string, readonly ScoredDocument[]>,
    options: { readonly name: string },
  );
  static fromTrec(text: string): Run;
  readonly name: string;
  readonly queries: ReadonlySet<string>;
  ranked(query: string): readonly ScoredDocument[]; // trec_eval's order
  toTrec(): string;
}
```

The constructor refuses, each with a `RangeError`: a run with no query, a query with no documents, a document listed twice for one query, a score that is not a finite number, and a name that is empty or holds white space ([ranking ADR 0007](./0007-trec-files-are-read-as-trec-eval-reads-them.md)). So a `Run` that exists can always be written to a TREC file and read back the same.

## Considered Options

- **`Rankings`, the first draft.** Ezz ruled against it: it keeps a coined word in place of the standard term.
- **`TrecRun`.** It names the class after one file format. The class holds the data, and the format is one method.
- **`Run` in `./ranking` beside the core's `Run`.** One name with two meanings in one package.
- **`Run` in `./ranking`, after the core's class takes another name.** This option is chosen, as Ezz ruled.

## Consequences

- The rename is a change a caller sees. Each host that imports the core's `Run` or reads `IdentifiedRun.run` changes its import in the same release window (`grep -rlw Run` in each consumer).
- `RunInfo.label` is where a run log names its run. A host that reads a TREC file gives `run.name` as the label.

## Confirmation

- After step 0 (6a3e2ee4), `grep -rnw Run packages/evals/src` finds only `./ranking`'s `Run`, and the typecheck of `evals` passes.
- ranx 0.3.21 `Run(run, name)` (`run.py:47`) and `Run.save` (`run.py:194-225`) give the shape and the name.
