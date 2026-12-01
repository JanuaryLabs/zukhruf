# The package runs its retrieval evals on promptfoo, and keeps no runner, result files or report

Accepted on 2026-11-30 (#6112). Decision 2 superseded in part on 2026-12-01 by evals [ranking ADR 0003](../../../evals/docs/adr/ranking/0003-nauc-is-in-the-core-and-the-confidence-scores-of-a-query-in-ranking.md) (#6830, Ezz: "Into evals core"): `nauc` and `confidenceScores` moved into `@zukhruf/evals`; `evaluateAbstention` and `withoutFirstResult` stay here.

Decision-makers: Ezz decided each part (#6112). On 2026-11-27 he set the direction: "we are going to use promptfoo for everything including converging mteb later into it". On 2026-11-30 he gave the go on the revised step ("Build S2 as revised: mteb runs on promptfoo, every score comes from ./ranking, and only nAUC stays in mteb?" → "Go, build it"), after he refused two numbers for one measure name ("I don't really want 2 different numbers. there should not be such case."). On the same day he chose to delete the MTEB result files and to keep the CO₂ tracker as a promptfoo hook ("remove the results and keep that evaluation as a prompt for hook or something"), and chose its output ("emissions.csv, as codecarbon"). He gave the go on the two views of the report as blocks of `@zukhruf/evals/report` ("Go, build both") and parked the many-model view ("park it", #6763). The zukhruf session 063409fa decided the rest from these decisions: the predictions files and `convertToReranking` go with the result files, the cross-encoder check goes with `AbsTask.evaluate`, and the `./report` export and the `@zukhruf/random` dependency go.

After [ADR 0003](./0003-the-package-keeps-the-retrieval-and-reranking-tasks-only.md), the package kept the retrieval and reranking tasks with its own runner. `evaluate()` ran a task, wrote MTEB's result files into a `ResultCache` and wrote a predictions file for each task. The package had its own port of pytrec_eval for the scores, its own paired bootstrap test (`pairedBootstrapTest`), its own report (`@zukhruf/mteb/report`) and its own tables (`toDataFrame`). `@zukhruf/evals` already had each of these parts for promptfoo runs: the ranking measures (`./ranking`, pytrec_eval per query, [evals ranking ADR 0001](../../../evals/docs/adr/ranking/0001-ranking-follows-pytrec-eval-per-query-and-the-run-takes-the-mean-of-the-queries.md)), `PairedBootstrap` over the tests of two runs ([evals ADR 0004](../../../evals/docs/adr/0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md)) and the blocks of `./report`. So the workspace had two runners and two copies of the scores, the bootstrap and the report.

Facts that the decision uses:

- promptfoo 0.126.0 constructs a provider of a file once for each provider entry, and calls `callApi` of that instance for each test. A `tests: file://tests.ts` with an async default export loads its tests. Both were probed on 2026-11-30. So a provider can index the corpus once and answer one query for each test.
- MTEB's scores of a query are those of trec_eval. `./ranking` orders the scored documents by the exact score and gives the greater id first on a tie, as trec_eval 10.0 does ([evals ranking ADR 0002](../../../evals/docs/adr/ranking/0002-ranking-orders-scored-ids-by-the-exact-score-as-trec-eval-10-does.md), commit 7c0ca3bf). MTEB's own MRR@k uses the same order. `cosSim` and `dotScore` give float32 values, so the order of trec_eval 9.0.8 (float32 scores) and the order of trec_eval 10.0 rank them alike.
- MTEB rounds the means of `ndcg`, `map`, `recall`, `precision` and `hit_rate` to 5 digits when it stores them. That is a habit of the display (BEIR rounds the same way), not a second number.
- nAUC (Gisserot-Boukhlef et al., 2024, arXiv 2402.12997) is in MTEB only. No package of the workspace has it.

## Decision

A retrieval task of this package runs as a promptfoo eval, and every score of a query comes from `@zukhruf/evals/ranking`.

1. **`@zukhruf/mteb/promptfoo` runs a task.** `RetrievalProvider.of({ task, model })` gives the class of a provider file: its first call loads the task and the model and indexes the corpus, and each call answers one query with its ranked documents. `retrievalTests(task)` gives one test for each query with qrels. `scorers` gives an assertion of `./ranking` for each score key of MTEB at MTEB's k values (1, 3, 5, 10, 20, 100 and 1000), and `retrievalScoreNames` lists the 42 keys (commit 1d0d0c15). `MtebScores.from(rows, task)` gives MTEB's score dict of the run: the 42 means, `accuracy`, the nAUC keys and `main_score` (commit e3b7ad74). The means are not rounded.
2. **Only nAUC stays in this package.** `src/evaluators/retrieval-metrics.ts` keeps `confidenceScores`, `nauc`, `evaluateAbstention` and `withoutFirstResult`. `./ranking` got `HitRate` (trec_eval `success_k`, commit 1af4afda) for MTEB's `hit_rate_at_k`.
3. **The CO₂ tracker is a promptfoo extension.** `EmissionsTrackerExtension` starts the ported codecarbon `EmissionsTracker` in `beforeAll`. Its `afterAll` sets the `run_id` of the tracker to promptfoo's eval id, stops the tracker and appends codecarbon 2.8.4's own row to `emissions.csv` (commits 49198cfc, b7d1e2aa and 36915f45).
4. **The runner and its outputs go.** The package deletes `evaluate()` and the evaluators (`evaluators/evaluator.ts`, `evaluators/retrieval-evaluator.ts`), MTEB's result files (`results/`) and `ResultCache` (`cache/`), the predictions files (`readPredictionsFile`, `convertToReranking`), `benchmarks/`, `timing.ts`, the ports of pytrec_eval (`dependencies/pytrec-eval.ts`) and packaging (`dependencies/packaging.ts`), tabulate (`dependencies/tabulate.ts`) and all of pandas but `DataFrame` and `toCsv`, which codecarbon's `emissions.csv` needs. `AbsTask` loses `evaluate`, `evaluateSubset`, the predictions methods, `addMainScore` and `unloadData`.
5. **The comparison and the report are those of `@zukhruf/evals`.** The package deletes `significance/` (`pairedBootstrapTest`, `perQueryScores`, `decide`): `PairedBootstrap` of `@zukhruf/evals` compares two promptfoo runs. It deletes `report/` and the `./report` export: its depth view is `Cutoffs` and its queries view is `TestScores` of `@zukhruf/evals/report` ([evals report ADR 0007](../../../evals/docs/adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md), commit f604eb4f).

## Considered Options

- **Keep `evaluate()` beside the promptfoo kit.** Two runners give two numbers for one measure name, and Ezz refused that.
- **Keep MTEB's result files and `ResultCache`.** Ezz chose to remove them. promptfoo gives each eval an id and writes its rows to the output file of `-o`, and `MtebScores` reads those rows.
- **Write the CO₂ number into each result of the eval** (an `afterEach` hook can merge `result.metadata` into each stored result). Ezz chose codecarbon's own `emissions.csv`, keyed by the eval id.
- **Build the many-model view of the report now.** Ezz parked it as #6763.
- **Run on promptfoo and keep the selected parts.** This option was selected.

## Consequences

- What is lost:
  - The many-model view of the report (all models ranked against one baseline) is gone until #6763. `Cutoffs` and `TestScores` take one run or a `RunPair`.
  - MTEB's result JSON files and their cache are gone. The package does not read or write a result folder of MTEB, and a second run of a model on a task runs again. The embedding cache (`CachedEmbeddingWrapper`) still keeps the embeddings between runs.
  - The time of each phase (`TimingStack`) and the evaluation time of a result are gone. promptfoo records the latency of each call.
  - `kgCo2Emissions` of a task result is gone. The emissions of an eval are its row in `emissions.csv`.
  - MTEB's tables (`toDataFrame`, `getAggregatedScores`, `Mean(Task)`) and their writers `toMarkdown` and `toLatex` are gone.
  - `convertToReranking` is gone. A reranking task gets its candidates from the `top_ranked` config of its dataset.
- [ADR 0001](./0001-the-package-is-a-port-of-mteb.md) holds for the scores: each score of a query equals MTEB's (`src/promptfoo/promptfoo.test.ts`). The files on disk that stay those of MTEB are the embedding cache and codecarbon's `emissions.csv`.
- The package no longer depends on `@zukhruf/random`. `@zukhruf/mteb@0.4.0` stays on npm with `evaluate()` ([ADR 0003](./0003-the-package-keeps-the-retrieval-and-reranking-tasks-only.md)).
- Commit 36915f45 of this repository holds the deleted code, with its golden tests.

## Confirmation

- `src/promptfoo/promptfoo.test.ts` runs promptfoo over the BM25 fixture: each score of a query equals the score that MTEB's evaluation gives it, and each key of `MtebScores.from` equals the key of the score dict that Python MTEB's `mteb.evaluate` gave for the fixture, rounded where MTEB rounds (commit e3b7ad74).
- The tests that read a main score from `evaluate()` now read it from `MtebScores` of a promptfoo run (`src/testing/mteb-scores-by-provider.ts`), against the values of Python MTEB in the fixtures.
- `src/promptfoo/emissions-tracker-extension.test.ts` runs an eval with the extension and reads the row that it appends (commit 36915f45).
- The change deleted 81 files and removed 51,185 lines; it added 3,326 lines, of which 999 are in 18 new files (tests, fixtures, the compare-models promptfoo config and this ADR). The type check had 0 errors, and the tests of the package passed, 335 of 335 (2026-11-30).
