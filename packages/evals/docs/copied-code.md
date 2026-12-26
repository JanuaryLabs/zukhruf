# Copied code

This package keeps copies of source code and of test code and data, each listed below with its places. The leaf classes of `FieldErrors` and `FieldDiff` are no copy since the walk gives each leaf pair its scoring category ([structured ADR 0017](adr/structured/0017-the-walk-gives-each-leaf-pair-its-muc-5-scoring-category-and-nearness-is-a-comparator-of-each-field.md), #6277). It held copies of the knowledge of `@zukhruf/mteb` until mteb deleted its own (the next section).

## No longer copies of mteb

The paired bootstrap, the shell of the report page and the verdicts of many scores are no longer copies (#6112 S2.4). mteb runs its evals on promptfoo, and its runner, its report (`@zukhruf/mteb/report`) and its paired bootstrap test (`pairedBootstrapTest`, `decide`) are deleted. This package holds the only copy of each:

- `PairedComparison` (`PairedBootstrap` until #7757): the pairing of two runs by test id, `ALPHA` and `decide` ([ADR 0004](adr/0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md)). Backlog #4009 closes with no copy to extract. Its p is no longer the two-sided bootstrap p of mteb: it comes from `PairedPermutation` of `@zukhruf/statistics` ([ADR 0014](adr/0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)).
- `HtmlRenderer`: the styles, the tooltip script, the escape and the number formats, and the page shell ([report ADR 0003](adr/report/0003-a-page-is-html-or-markdown-text-in-the-base-layer.md)). mteb's depth and queries views are `Cutoffs` and `TestScores` ([report ADR 0007](adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md)).
- The verdicts of many scores: `PairedVerdicts` of the core (since #7631), then `ManyToOneVerdicts` (since #7746, [ADR 0013](adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md)); `Verdicts` of `./report` renders the verdicts of one change. Backlog #6288 closes with no copy to extract.

## Moved out with the dataset card

`pathRefusal` of `src/hugging-face/path-refusal.ts`, a copy of the path rule of `@zukhruf/fs` (`isValidName`, `src/valid-name.ts`, #10865), left this package with the dataset card (#10632). `DatasetCard.parse` of `@zukhruf/hugging-face` holds the rule now (`isInside`, `src/dataset-card.ts`), and [its ledger](../../hugging-face/docs/copied-code.md) records the copy.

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

**The configs of a Hugging Face dataset card and MTEB's names for the parts of a retrieval split (source code).**

- Home: the card is `DatasetCard` of [`@zukhruf/hugging-face`](../../hugging-face/README.md) (#10632, [hugging-face ADR 0001](../../hugging-face/docs/adr/0001-the-dataset-card-and-its-data-files-are-a-package-since-elt-needs-them-without-evals.md)); the column types are the parquet schema of each file ([ranking ADR 0023](adr/ranking/0023-a-hugging-face-dataset-layout-writes-parquet-whose-schema-types-each-column.md)). MTEB's names stay in `src/ranking/hf-dataset-layout.ts` and in `PARTS` of `src/ranking/hf-named-files.ts` ([ranking ADR 0015](adr/ranking/0015-a-hugging-face-dataset-layout-reads-a-subset-and-split-by-mtebs-config-names-and-writes-as-push-to-hub-does.md)).
- Copy: Ezz's mteb repository (`~/Desktop/experiments/mteb`): `packages/mteb/src/abstasks/retrieval-dataset-loaders.ts` (`#name`, `#queriesConfig`, `#loadQrels`, `#splitOf`, lines 142-205), MTEB's config names only (#8021). The card itself has one home since mteb 75a6ea8 (#8784): the loader reads it through `DatasetCard`, and mteb's own card parser is deleted with `loadDataset`.
- Same: the configs `<subset>-corpus|queries|qrels`, or `corpus`, `query` over `queries`, and `default` then `qrels`; the asked split or the config's only split.
- Changed: evals reads the config `query` only with no subset, where mteb reads it for a subset too; mteb also reads the optional `top_ranked` and `instruction` configs; mteb reads one JSON Lines file for each split, where evals reads the list of a split's files, globs resolved, as JSON Lines or parquet ([ranking ADR 0022](adr/ranking/0022-a-corpus-stays-on-disk-and-is-read-by-id-or-in-order.md)).
- A fix to MTEB's config names is made in both. The card's knowledge lives only in `DatasetCard`: mteb imports it since 75a6ea8 (#8784). agent-backlog writes its cards through `DatasetCard` since agent-backlog 6201ebf (#8780), in `packages/datasets/src/draft/release-folder.ts` now.

**An AsyncBuffer of hyparquet over a FileHandle of @zukhruf/fs (source code).**

- Places: `asyncBuffer` of `src/ranking/parquet-file.ts` (copy, #8930, #8931, [ranking ADR 0022](adr/ranking/0022-a-corpus-stays-on-disk-and-is-read-by-id-or-in-order.md)), `buffer` of `OpenFile` in elt's `packages/codecs/parquet/src/open-file.ts` (a copy of this copy, elt 39b101830) and `recordsOf` of offers-evals' `apps/sob/src/tests.ts` (source), after the recipe "Read parquet rows at a Hub commit" of `@zukhruf/fs`, which fs ADR 0018 removed with the Hugging Face file system (#9032).
- Same: `byteLength` from the `stat` of the handle, and `slice(start, end = size)` as positional `handle.read`s into a new `Uint8Array` of `end - start` bytes, whose `buffer` it gives; a slice that the file cannot fill is an `Error` that names the file and the bytes read of the bytes asked at `start`.
- Changed: the copy is a function of its own that gives the `AsyncBuffer`, and its error names the file by its name in the file system; the source builds it inline in `recordsOf` and names `root/path` of its file system. The copy fills a slice by reads of at most 1 GiB until a read gives 0 bytes, as elt's does (#10162); the source still asks for a slice in one read, so it refuses a short read and cannot read a column chunk of 2 GiB. elt's also stops at an abort signal and remembers each error of a read.
- The set of the errors of a read is a second copy too: `#readErrors` of `Decoder` in `src/ranking/parquet-file.ts` (copy, #10865) and `isReadFailure` of `OpenFile` in elt's `packages/codecs/parquet/src/open-file.ts` (source), so that an error of the read is not called a bad file. The decompressor case differs: elt's also keeps a `RangeError` of the decompressor out of "bad file", because it can be a lack of memory; here a good file whose page cannot be allocated is refused as bad data. Backlog #8994 covers this pair too.
- A fix to one copy is made in all three, and the commit names the files. Backlog #8994 moves the adapter into one place designed from hyparquet's `asyncBufferFromFile` and the `FileSystem` port. It is due at this third place (root ADR 0001, rule 2); Ezz deferred it until elt's Parquet files source is released. The source is on npm since 2026-12-25 (elt a812a3123), so the deferral is over. #8994 now waits for the decision that it names: whether `@zukhruf/fs` gets the random-access reader.

**The split name of Hugging Face datasets (source code).**

- Places: `SPLIT_NAME` of `packages/hugging-face/src/dataset-card.ts` (source, not exported by the package) and `SPLIT` of `packages/evals/src/ranking/hf-dataset-layout.ts` (copy, #10632).
- Same: `_split_re` of datasets (`datasets/naming.py:29`): words joined by dots, with no dash.
- Changed: the source takes a letter or a number of any script, as `\w` of Python does; the copy takes ASCII letters and digits only. The copy checks the `split` that a host gives to the constructor of `HfDatasetLayout`, with a `RangeError`.
- A fix to the rule is made in both, and the commit names both files. A third place asks `@zukhruf/hugging-face` to export the rule.

**A sentence for each problem of a config (source code).**

- Places: `describe` of `packages/nx/src/dataset/scripts/check.ts` (source, #9426) and `described` of `packages/evals/src/ranking/hf-dataset-layout.ts` (copy, #10632).
- Same: one `switch` over the kinds of `DataFilesProblem` of `@zukhruf/hugging-face`, and what each one means.
- Changed: the source prints lines, each of which starts with the file that it is about, so a problem with several files gives several lines; the copy gives one part of the message of a `RefusedDataError`, or of the `RangeError` of a refused `write`, and that part names the config first.
- A new kind stops both from compiling. A fix to what a kind means is made in both, and the commit names both files. A third place asks `@zukhruf/hugging-face` for the sentence.

**A write through a draft beside the file and a rename (source code).**

- Places: `Drafts` of `src/ranking/drafts.ts` (copy, #8930, [ranking ADR 0022](adr/ranking/0022-a-corpus-stays-on-disk-and-is-read-by-id-or-in-order.md)) and `atomicWrite` of `@zukhruf/fs`, `src/atomic-write.ts` (source).
- Same: the content goes to a draft beside the path, which then replaces the path by a rename, so a failed write leaves the path as it was and a file can be written from the rows of the file it replaces; a draft that never moved is removed.
- Changed: `Drafts` streams each file from an `AsyncIterable` and moves every draft of one write after all are whole, with a plain `rename`; `atomicWrite` takes one whole `string` or `Uint8Array` and replaces with `replaceFile`, which retries a Windows rename by its clock. `Drafts` also makes the folder of a file and, when the write fails, removes each empty folder that it made, with no error when it cannot; `atomicWrite` makes no folder.
- A fix to the draft and rename rules is made in both, and the commit names both files. Backlog #8995 waits for a third place, or a Windows evals write that fails on its rename, which moves both onto one streaming atomic write of `@zukhruf/fs`.

**The files of a dataset folder, as a walk lists them (source code).**

- Places: the private `#list` of `DatasetRepository` in `packages/hugging-face/src/dataset-repository.ts` (source, #10632) and `listFolder` of `packages/evals/src/ranking/folder-listing.ts` (copy, #9635, [ranking ADR 0027](adr/ranking/0027-a-hugging-face-dataset-layout-gives-a-split-a-queries-file-of-its-own-unless-its-qrels-judge-each-of-its-queries.md)).
- Same: every entry of the folder and of each folder below it, hidden names too, by its path from the root; a symbolic link is an entry of its own, and the walk goes into no link to a folder. `HfDatasetLayout.read` finds its files by the first walk and `write` checks the folder by the second, so a difference lets `write` accept a folder that `read` cannot read.
- Changed: the source gives one list of the entries that are no folder, through a `FileSystem`, and rejects when the folder is not there. The copy reads the disk, since a `FileSystem` does not say what is a link. It also keeps the names of the folders and which entries are links, and tells a file from a link that leads to none, a named pipe and other entries (a link that the process may not follow counts as a file, as in the source), since `write` must know what is at a path before it replaces it; a folder that is not there holds nothing.
- A fix to one walk is made in both, and the commit names both files. Backlog #11307 waits for a third place.

**The readers of a JSON result that name the path they refuse (source code).**

- Places: `src/ranking/json-verdicts.ts` (source) and `src/ranking/json-decision.ts` (copy, capricious #8014, [ADR 0020](adr/0020-a-decision-ships-a-change-only-when-its-success-measures-win-and-its-guardrails-hold.md)).
- Same: `refused`, `object`, `string`, `number`, `oneOf`, `array`, `written`, `readTest` and `marginalInterval`: a `RefusedDataError` "`<path>` of the … JSON is `<expected>`, not `<value as JSON>`". Both check an object with the core's `isJsonObject`.
- Changed: the copy names "the decision JSON" where the source names "the verdicts JSON", adds `boolean`, and has no `atLeastOne` or `atLeastTwo`. The copy's `written` and `marginalInterval` say "decide the runs again" where the source's say "compare the runs again", and name "a decision" where the source names "a comparison"; a decision's test carries the same marginal interval since zukhruf #8364 ([ADR 0022](adr/0022-a-verdicts-record-carries-its-means-its-effect-size-and-its-intervals-method.md), [ADR 0023](adr/0023-the-marginal-and-simultaneous-interval-of-a-verdict-is-bca.md)).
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

**The reading of one row of MTEB's qrels (source code).**

- Places: `readQrels` of `src/ranking/hf-qrels.ts` (source) and `JsonLinesQrels.parse` of `src/ranking/json-lines-qrels.ts` (copy, #8963; backlog #9045 waits on a third consumer, [ranking ADR 0024](adr/ranking/0024-qrels-and-a-run-are-also-json-lines-under-the-keys-a-host-names.md)).
- Same: the grade of a row is a whole number or its string, refused with `row.fieldError` otherwise, and `Judgments.add` takes the row's place, its query id and its document id through `row.id`, and the grade as a string, as MTEB's RetrievalDatasetLoader casts a row.
- Changed: `readQrels` reads the keys `query-id`, `corpus-id` and `score` from the rows of `RowFile`s, JSON Lines or parquet, and takes a `bigint` grade of parquet's INT64; `JsonLinesQrels.parse` reads the keys that the host names from the lines of a text, where JSON holds no `bigint`.
- A fix to one copy is made in both, and the commit names both files. A third place moves the reading of a grade row into one function of `src/ranking/qrels-format.ts`, beside `Judgments`, that each reader calls.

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

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                                                                                                                                                                                                                                                                                                                                                                                                     | Source                                                                   | What changed                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `row`, the test "the types refuse a log whose samples have no model calls, calls of no model, no call of their own, an answer replayed whole that lists a new model call or an empty list of runs, and Latency reads the same log" and the test "the types refuse a log whose samples have no call and an empty list of runs, and take a log of calls or of model calls" in `src/report/latency.test.ts` | The same in `src/report/cost.test.ts`                                    | `row` reads a cell by its index without the assertion that the row has cells; the block of the test is the same. |
| `value` and `tests` in `src/report/test-scores.ts`                                                                                                                                                                                                                                                                                                                                                       | The same in `src/report/tests-moved.ts`                                  | `value` gives `Number.NaN` where the source gives `undefined`; `tests` is the same.                              |
| `tests` in `src/report/test-scores.ts`                                                                                                                                                                                                                                                                                                                                                                   | The same in `src/report/repeat-spread.ts`                                | Nothing.                                                                                                         |
| `tests` in `src/report/tests-moved.ts`                                                                                                                                                                                                                                                                                                                                                                   | The same in `src/report/repeat-spread.ts`                                | Nothing.                                                                                                         |
| `readIfAny` in `src/ranking/hf-dataset-layout.ts`                                                                                                                                                                                                                                                                                                                                                        | `readCleanShutdown` in `packages/election/src/sqlite/sqlite-election.ts` | Only the name; the body is the same token for token.                                                             |
