# Copied code

This package keeps copies of source code and of test code and data, each listed below with its places. The leaf classes of `FieldErrors` and `FieldDiff` are no copy since the walk gives each leaf pair its scoring category ([structured ADR 0017](adr/structured/0017-the-walk-gives-each-leaf-pair-its-muc-5-scoring-category-and-nearness-is-a-comparator-of-each-field.md), #6277). It held copies of the knowledge of `@zukhruf/mteb` until mteb deleted its own (the next section).

## No longer copies of mteb

The paired bootstrap, the shell of the report page and the verdicts of many scores are no longer copies (#6112 S2.4). mteb runs its evals on promptfoo, and its runner, its report (`@zukhruf/mteb/report`) and its paired bootstrap test (`pairedBootstrapTest`, `decide`) are deleted. This package holds the only copy of each:

- `PairedComparison` (`PairedBootstrap` until #7757): the pairing of two runs by test id, `ALPHA` and `decide` ([ADR 0004](adr/0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md)). Backlog #4009 closes with no copy to extract. Its p is no longer the two-sided bootstrap p of mteb: it comes from `PairedPermutation` of `@zukhruf/statistics` ([ADR 0014](adr/0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)).
- `HtmlRenderer`: the styles, the tooltip script, the escape and the number formats, and the page shell ([report ADR 0003](adr/report/0003-a-page-is-html-or-markdown-text-in-the-base-layer.md)). mteb's depth and queries views are `Cutoffs` and `TestScores` ([report ADR 0007](adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md)).
- The verdicts of many scores: `PairedVerdicts` of the core (since #7631), then `ManyToOneVerdicts` (since #7746, [ADR 0013](adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md)); `Verdicts` of `./report` renders the verdicts of one change. Backlog #6288 closes with no copy to extract.

## Moved out with the dataset card

`pathRefusal` of `src/hugging-face/path-refusal.ts`, a copy of the path rule of `@zukhruf/fs`, left this package with the dataset card (#10632). No copy is left: `@zukhruf/fs` exports the rule as `isValidName` (#11001), and `DatasetCard` of `@zukhruf/hugging-face` calls it.

## Moved out with the test collection

The test collection, its files and its pool left this package for `packages/collections` of the [capricious repo](https://github.com/ezzabuzaid/capricious) in f6504c060 (#11270, [ranking ADR 0030](adr/ranking/0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)). Five entries of this ledger were about that code. The [ledger of `@capricious/collections`](https://github.com/ezzabuzaid/capricious/blob/main/packages/collections/docs/copied-code.md) holds them now, and a fix to one of them names no file of this package:

- MTEB's names for the parts of a retrieval split, shared with Ezz's mteb repository (#8021).
- The set of the errors of a read, shared with the Parquet codec of elt (#10865).
- The checks of the footer of a Parquet file, shared with the same codec (#11465, #11477).
- The name of a file before a refusal that knows no file, in two files of that package (#11270).
- The text of a file that may not be there, shared with `@zukhruf/election`.

## Extracted at their third place

- **The check that each experiment of a comparison has its own id.** It was copied in `src/scoring/many-to-one-verdicts.ts` and `src/scoring/all-pairs-verdicts.ts` (#7746). `RiskAwareDecision` was its third place (capricious #8014), so it moved beside `IdentifiedExperiment`: `assertOwnIds` of `src/scoring/paired-comparison.ts`, which all three call.
- **The guard of a JSON object** (an object that is neither null nor an array). It was in `src/ranking/json-qrels.ts`, `src/ranking/json-verdicts.ts` and `src/ranking/dataset-card.ts` (`isObject`), `src/structured/schema/is-record.ts` (`isRecord`) and inline in `ProbabilityComparer` of `src/classification/probability-comparer.ts`; `JsonDecision` was one more place (capricious #8014). Three families use it, so it moved into the core (ADR 0001): `isJsonObject` of `src/json/is-json-object.ts`, and each place calls it.
- **The refusal of text that is not JSON.** It was in `src/ranking/json-qrels.ts` and `src/ranking/json-lines-file.ts`; `JsonVerdicts` and `JsonDecision` were the third and the fourth place (#10865). It is `parseJson` of `src/json/parse-json.ts`, and each reader gives its own message.

## Copies in source files

**The span of the times of many runs (source code).**

- Places: `#claim` of `src/report/build.ts` and `span` of `src/report/latency.ts` (#8093, [ADR 0017](adr/0017-the-speed-of-runs-is-their-build-their-latency-at-p50-p95-and-p99-and-their-throughput-one-row-per-run.md)).
- Same: the least and the most time through `duration`, written as "1.00 s to 3.00 s", or as one time when the two read the same.
- Changed: `Build` writes it inline in its claim; `Latency` writes the span of the runs' medians and of their 99th percentiles.
- A fix to one copy is made in both. A third place moves it into `src/report/data-tables.ts`, next to `duration`.

**The readers of a JSON result that name the path they refuse (source code).**

- Places: `src/ranking/json-verdicts.ts` (source) and `src/ranking/json-decision.ts` (copy, capricious #8014, [ADR 0020](adr/0020-a-decision-ships-a-change-only-when-its-success-measures-win-and-its-guardrails-hold.md)).
- Same: `refused`, `object`, `string`, `number`, `oneOf`, `array`, `written`, `readTest` and `marginalInterval`: a `RefusedDataError` "`<path>` is `<expected>`, not `<value as JSON>`". Both check an object with the core's `isJsonObject`.
- Changed: the copy adds `boolean`, and has no `atLeastOne` or `atLeastTwo`. The copy's `written` and `marginalInterval` say "decide the runs again" where the source's say "compare the runs again", and name "a decision" where the source names "a comparison"; a decision's test carries the same marginal interval since zukhruf #8364 ([ADR 0022](adr/0022-a-verdicts-record-carries-its-means-its-effect-size-and-its-intervals-method.md), [ADR 0023](adr/0023-the-marginal-and-simultaneous-interval-of-a-verdict-is-bca.md)).
- A fix to one copy is made in both. A third JSON result format of this package moves the readers into one module of `./ranking`, designed from a schema validator's error paths, and every format uses it.

**The check that a coverage holds each run of the design (source code).**

- Places: `compareRuns` of `src/ranking/compare-runs.ts` (source) and `readCoverage` of `src/ranking/json-verdicts.ts` (copy, #8686).
- Same: each run of `ComparisonDesign.from(design).systems` has an entry in `coverage.unjudged`, and the refusal says "`<comparison>` compares `<run>`, and no coverage is of it; coverage of: `<runs>`".
- Changed: `compareRuns` throws a `TypeError` for the first run without coverage and leaves out the coverage of a run outside the design; `JsonVerdicts.parse` throws a `RefusedDataError` at `$.coverage.unjudged` that names every run without coverage, and another that names every run outside the design ("`<comparison>` does not compare `<run>`, and coverage is of it"), since `compareRuns` never writes one.
- A fix to one copy is made in both, and the commit names both files. A third place moves the check beside `Coverage` in `src/ranking/comparison-result.ts`.

**The confusion matrix of two lists of labels with the labels of the caller (source code).**

- Places: `src/classification/class-counts.ts` (`ClassCounts`, its `#pairs` and `confusionMatrix()`) and `src/classification/confusion-matrix.ts` (`ConfusionMatrix`) here (source), and `CohenKappa.of` of `@zukhruf/statistics` `src/agreement/cohen-kappa.ts` (copy, zukhruf #7182, backlog #8384), recorded there in `packages/statistics/docs/copied-code.md`.
- Same: `confusion_matrix(y_true, y_pred, labels=labels)` of scikit-learn: a row for each label of the first list and a column for each label of the second, in the order of the labels, and the count of each pair of labels.
- Changed: this package adds the weight of each answer into a map of maps, row by row, has no matrix for answers with a set of classes (multilabel), and leaves out a pair with a label outside its class set, as scikit-learn does. The copy keeps a flat array of whole counts and throws a `RangeError` for a label outside `labels` (statistics ADR 0008). This package depends on `@zukhruf/statistics`, so the copy cannot import this matrix.
- A fix to one copy is made in both, and the commit names both files. A third place moves the confusion matrix into `@zukhruf/statistics`, designed from scikit-learn's `confusion_matrix`, and this package and `CohenKappa` import it.

**The sentence of an empty id, and the text of a value in a refusal (source code).**

- Places: each source is in this package, and each copy is in `packages/collections` of the [capricious repo](https://github.com/ezzabuzaid/capricious) since capricious 341362f (#11270), whose `docs/copied-code.md` records the same two:
  - `emptyId` of `src/ranking/empty-id.ts`; the copy is in `src/empty-id.ts` there.
  - `valueText` of `src/ranking/row.ts`, with the private `bigints` and `json` that it needs; the copy is in `src/value-text.ts` there.
- Same: the whole of `emptyId`, so that both packages refuse an empty id with one sentence; and `valueText`, `bigints` and `json` with their comments.
- Changed: the comment of the copy of `emptyId` says that ranking ADR 0029 is one of `@zukhruf/evals`.
- They are the only source code that is in both repositories. The rest of the test-collection code is in capricious alone since f6504c060.
- `./ranking` exports neither: an export would serve that package alone.
- A fix to one copy is made in both, and the commit names both files. A third place moves `emptyId` into one package (#11561). The copy of `valueText` goes when both places use the public function of `@zukhruf/errors` that #10963 asks for.

## Copies in test files

**A sample of a structured answer against its case (test data).**

- Places: `src/structured/report/field-diff.test.ts` and `src/structured/report/field-errors.test.ts`.
- Same: the `answered` sample of a real `Case` with an answer, and the run info.
- A third place moves it into a test fixture of `./structured`.

**The render check of a section over a log of calls (test code).**

- Places: `src/report/latency.test.ts` and `src/report/cost.test.ts` (split from one test of `CostAndLatency`, core ADR 0012, #7630).
- Same: a `test.each` that renders the section with `render` of `src/testing/render.ts` and checks the claim in the HTML, the Markdown heading and no NaN, with a case of new calls and a case of a fully replayed run.
- Changed: the name of the section in the test's title; each file's own `sample` builder; Cost builds through `section(samples)` and has the cases "with new calls", "with every call replayed" and "with no model call" (ADR 0018, #8183); Latency builds `new Latency(logs)` and has "with new calls", "with every answer replayed" and "of many runs, one replayed in full".
- A fix to one copy is made in both. A third place moves it into `src/testing/`.

**The texts of a section's table (test code).**

- Places: `src/report/verdicts.test.ts` and `src/report/validity-gap.test.ts`.
- Same: `texts(section)`, the section's table from the file's own `table`, with each cell given as its text.
- Changed: the type of the section it takes.
- A fix to one copy is made in both. A third place moves it into `src/testing/`.

**The table of a speed section (test code).**

- Places: `src/report/build.test.ts` and `src/report/throughput.test.ts` (#8093, ADR 0017).
- Same: `table(logs)`, the first primitive of the section as a `Table`, with its columns, each cell as its text, and the set of the cells' tones.
- Changed: the section it builds (`Build` or `Throughput`) and the type of its logs.
- A fix to one copy is made in both. A third place moves it into `src/testing/`.

**A scripted paired comparison (test code).**

- Places: `src/report/verdicts.test.ts` and `src/scoring/many-to-one-verdicts.test.ts` (#7746; a scripted paired bootstrap until #7757).
- Same: 11 tests, `a`, `b` and 9 tests of no whole, so that the permutation test draws; and a `PairedComparison` whose `stream` gives every verdict one scripted index function, which tells the bootstrap's calls (`n` = 11) from the permutation test's (`n` = 2) and keeps its counts across the verdicts (#8224). For the i-th verdict, the first `extreme[i]` bootstrap resamples are `[a, a, c, …, k]` and the others `[a, b, c, …, k]`, and the first `extreme[i]` permutation resamples swap no pair and the others swap every pair, so its p is 2 · (`extreme[i]` + 1) / (resamples + 1), at most 1. An untested verdict draws no swap, and the next verdict starts its swaps from 0.
- Changed: the many-to-one copy takes the number of resamples and counts the indices drawn; the verdicts copy fixes 999 resamples.
- A fix to one copy is made in both. A third place moves it into `src/testing/`.

**The per-query scores of a scripted run (test code).**

- Places: `src/ranking/decide-runs.test.ts` and `src/ranking/json-decision.test.ts` (capricious #8014 step D2, evals ADR 0020).
- Same: `runScores(run, queries, measures)`, a `RunScores` whose scores give each measure `value(at)` for the queries `q1`…`qN`.
- Changed: the json-decision copy fixes 30 queries; the decide-runs copy takes the number of queries.
- A fix to one copy is made in both. A third place moves it into `src/testing/`.

**The parts that a test builds from one query and one document (test code).**

- Places: `Parts`, `idsIn`, `LATER`, `KEPT` and the ids of `src/ranking/empty-id.test.ts` (source), and their copy in `packages/collections/src/empty-id.test.ts` of the capricious repo, since the tests of that file are split between the two packages (#11270).
- Same: `ids`, `judged` and `qrels` of `Parts`, and `idsIn`, `LATER` and `KEPT`.
- Changed: `case`, `run` and `scores` of `Parts` are here only, and the corpus, the topics and the collection of `Parts` are there only.
- A test helper stays copied across packages. A fix to one copy is made in both, and the commit names both files.

**The files that BEIR, ranx and trec_eval read, and the script that records what they read (test data).**

- Places: the folder `src/fixtures/test-collections` (source), which the golden tests of `Qrels` and `Run` read, and its copy in `packages/collections/src/fixtures/test-collections` of the capricious repo (#11270).
- Same: the content of each input, and of each written file that is here.
- Changed: the folder `written/json`, its key in `expected.json` and its function in `generate.py` are there only. Prettier formats `expected.json` and `ranx/qrels.json` there. The comments of `generate.py` name its path there and the golden tests that are here.
- A change to a part of `generate.py` that both have is made in both, and each `expected.json` is made again by its script.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                                                                                                                                                                                                                                                                                                                                                                     | Source                                    | What changed                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `row`, the test "the types refuse a log whose samples have no model calls, calls of no model, no call of their own, an answer replayed whole that lists a new model call or an empty list of runs, and Latency reads the same log" and the test "the types refuse a log whose samples have no call and an empty list of runs, and take a log of calls or of model calls" in `src/report/latency.test.ts` | The same in `src/report/cost.test.ts`     | `row` reads a cell by its index without the assertion that the row has cells; the block of the test is the same. |
| `value` and `tests` in `src/report/test-scores.ts`                                                                                                                                                                                                                                                                                                                                                       | The same in `src/report/tests-moved.ts`   | `value` gives `Number.NaN` where the source gives `undefined`; `tests` is the same.                              |
| `tests` in `src/report/test-scores.ts`                                                                                                                                                                                                                                                                                                                                                                   | The same in `src/report/repeat-spread.ts` | Nothing.                                                                                                         |
| `tests` in `src/report/tests-moved.ts`                                                                                                                                                                                                                                                                                                                                                                   | The same in `src/report/repeat-spread.ts` | Nothing.                                                                                                         |
