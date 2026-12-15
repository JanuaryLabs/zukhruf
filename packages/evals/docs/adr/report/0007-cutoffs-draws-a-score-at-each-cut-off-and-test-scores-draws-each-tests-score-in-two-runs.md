# Cutoffs draws a score at each cut-off, and TestScores draws each test's score in two runs

Changed 2026-12-10, #7501 step 0: Run is Experiment. The scorecard class `Run` is `Experiment`, Braintrust's and LangSmith's word for one scored pass over a dataset, so that "run" can mean the TREC run (ranking ADR 0009). `IdentifiedRun` is `IdentifiedExperiment`, whose field is `experiment`, `RunLog#run()` is `RunLog#experiment()`, and `src/scoring/run.ts` is `src/scoring/experiment.ts`. The text below keeps the names of its date.

Changed 2026-12-15, #8366: the name at a cut-off is `${score}@${k}`, ir_measures' `measure@k` and the name that each measure of `./ranking` prints (`R@10`, `Success(rel=2)@5`), not `${score}_at_${k}` ([ranking ADR 0020](../ranking/0020-a-ranking-measure-owns-its-ir-measures-name.md)). The text below keeps the names of its date.

Status: accepted (2026-11-30, #6112 S2.4). Built in `src/report/cutoffs.ts` and `src/report/test-scores.ts`.

Decision-makers: Ezz chose the two blocks, their names and their inputs on 2026-11-30 ("Add Cutoffs (a score at each cut-off, as a line) and TestScores (each test's score per run, as a heatmap) to @zukhruf/evals/report"), one run or a `RunPair`, with many runs parked as #6763. The zukhruf session 063409fa decided the out-of-reach area, the flat rule and the claims from the evidence below.

`@zukhruf/mteb/report` draws two views of a retrieval run that no block of `./report` drew: the depth view (`packages/mteb/src/report/page.ts`, `depth`), recall at each k of the task with an "out of reach" area, and the queries view (`queries`), a heatmap of the main score of each query in each model, its rows in the order of the challenger's gain over the baseline, with a tie when two scores agree to three digits (`Math.abs(number) < 0.0005`). #6112 S2.4 deletes mteb's report, so these views become blocks of `./report` on the Line and Heatmap primitives of the core, which a renderer already draws (ADR 0008, ADR 0011). A score at a cut-off is a name such as `recall_at_10`, as the scorers of `./ranking` and mteb's `./promptfoo` give it, and as trec_eval prints `recall_10`.

## Decision

1. **`Cutoffs(input: RunLog | RunPair, { score, cutoffs, bootstrap })` gives one Line.** It has a step for each cut-off k, labelled `@k`, in the order the caller gives, and a series for each run, the baseline first, named by the run's label. The value at a step is `Run#total` of `${score}_at_${k}` and its interval is the `Bootstrap`'s, as `Summary` and `Trend` measure a score (report ADR 0004), drawn run by run and cut-off by cut-off. The line carries a table of a row for each cut-off (ADR 0011).
2. **The out-of-reach area is dropped.** mteb computes it from the qrels (`report.ts`, `bestRecall`: the mean over the queries of `min(k, relevant) / relevant`): it is the recall of a perfect ranking, so it is the score of a run, the run of a provider that answers each query with its relevant documents. A host that wants it on a page scores that run. It holds only for recall (a perfect nDCG is 1 at every k, a perfect precision is `min(k, relevant) / k`), so a block that takes any score cannot compute it, and a Line has no area. A host-passed series was rejected: it would put a number that is not a run's beside the runs, with no interval and no table row of its own.
3. **`TestScores(pair: RunPair, { score })` gives one Heatmap.** It has a row for each test and the two runs as its columns, baseline first. A cell is the mean of the test's epochs (as `TestsMoved` reads a test), and NaN, an empty dashed cell, where the test has no ratio of the score or its mean has no whole, since `Ratio.value` gives 0 there (report ADR 0002). The rows go from the largest gain (change − baseline) to the largest loss, ties by test id, as mteb sorts; the tests without a value in both runs go last, by id. The table gives each test's two values and its move.
4. **A test moved when its two values differ at all.** mteb's 0.0005 is a rule of its display: its delta prints three digits. Here the same answers give the same scorecard and so the same double, so an exact rule meets no float noise, and `TestsMoved` on the same page counts a test as moved when `move !== 0`: with 0.0005, the two blocks would count other tests. The table prints the move with its sign, so a move under the printed digits reads `+0.000`, not `0.000`.
5. **The claims count, and say no more (report ADR 0002).** `TestScores`: "e5 scores higher than bm25 on ndcg_at_10 on 2 of 3 tests, lower on 0 and the same on 1", with the tests that have no value in both runs counted apart ("; 2 tests have no value in both runs"); mteb counted them as ties. `Cutoffs` of one run: the score at its first and last valued cut-off; of a pair: the cut-offs where the change is higher and lower, over the cut-offs that both runs value, and both values at the last of them. Neither claim tests chance: `Verdicts` does.
6. **A score that a run does not give is an Error from `Run#total`, as in `Summary`, `TestsMoved` and `Trend`.** An empty or non-whole cut-off is a RangeError.

## Considered Options

- **Keep mteb's views in mteb on its own HTML.** #6112 deletes mteb's report: its pages become a `Page` of `./report` blocks.
- **A many-run Cutoffs and TestScores now.** Ezz parked it on 2026-11-30 (#6763).
- **`TestScores` as a part of `TestsMoved`.** `TestsMoved` answers which tests moved and how far: a scatter of the tests with a value in both runs and a table of the moved tests, largest move first, cut at `widest`. `TestScores` answers how each test scores in each run: every test is a row, including the ones that did not move and the ones with a value in one run only, and a heatmap reads the level of each test (a query that both runs fail is dark in both columns) where a scatter reads only the move. mteb drew its queries view for this level, beside its significance table. Two questions, two blocks (report ADR 0001).
- **The flat rule of mteb (`< 0.0005`).** Rejected by point 4.

## Consequences

- mteb's depth and queries views can go with mteb's report (#6112 S2.4).
- `TestScores` is the first producer of `Heatmap`. The Heatmap's 0..1 range is the primitive's contract, not checked: a score outside it draws clamped by the HTML renderer and printed as is in the table.
- A page that wants the ceiling of recall scores a perfect run; with two runs only, that run takes the place of one of the pair until #6763.

## Confirmation

`src/report/cutoffs.test.ts` (13 tests) and `src/report/test-scores.test.ts` (10 tests) build `RunLog`s by hand and read the blocks through `@zukhruf/evals/report`: the series equal `Run#total` and `Bootstrap.interval` of each run at each cut-off; the claims' numbers; the row order, the columns, the values and the NaN cell; the up, down and same counts and the flat rule (a move of 1/10000 counts). `mutate.mjs` (write-test, coding 1.8.11) caught all ten mutants: rows sorted ascending, ties not by id, the flat rule at 0.0005, the tests without a value counted as the same, a series mapped to the other run, the interval dropped, a missing value read as 0, a tie counted as lower, a cut-off with one missing value counted, and the heatmap's columns swapped.
