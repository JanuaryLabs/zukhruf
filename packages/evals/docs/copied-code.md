# Copied code

This package keeps copies of source code and of test code and data, each listed below with its places. The leaf classes of `FieldErrors` and `FieldDiff` are no copy since the walk gives each leaf pair its scoring category ([structured ADR 0017](adr/structured/0017-the-walk-gives-each-leaf-pair-its-muc-5-scoring-category-and-nearness-is-a-comparator-of-each-field.md), #6277). It held copies of the knowledge of `@zukhruf/mteb` until mteb deleted its own (the next section).

## No longer copies of mteb

The paired bootstrap, the shell of the report page and the verdicts of many scores are no longer copies (#6112 S2.4). mteb runs its evals on promptfoo, and its runner, its report (`@zukhruf/mteb/report`) and its paired bootstrap test (`pairedBootstrapTest`, `decide`) are deleted. This package holds the only copy of each:

- `PairedComparison` (`PairedBootstrap` until #7757): the pairing of two runs by test id, `ALPHA` and `decide` ([ADR 0004](adr/0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md)). Backlog #4009 closes with no copy to extract. Its p is no longer the two-sided bootstrap p of mteb: it comes from `PairedPermutation` of `@zukhruf/statistics` ([ADR 0014](adr/0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)).
- `HtmlRenderer`: the styles, the tooltip script, the escape and the number formats, and the page shell ([report ADR 0003](adr/report/0003-a-page-is-html-or-markdown-text-in-the-base-layer.md)). mteb's depth and queries views are `Cutoffs` and `TestScores` ([report ADR 0007](adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md)).
- The verdicts of many scores: `PairedVerdicts` of the core (since #7631), then `ManyToOneVerdicts` (since #7746, [ADR 0013](adr/0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md)); `Verdicts` of `./report` renders the verdicts of one change. Backlog #6288 closes with no copy to extract.

## Copies in source files

**The count format of a report section (source code).**

- Places: `src/report/cost.ts` and `src/report/latency.ts` (split from `CostAndLatency`, core ADR 0012, #7630).
- Same: `const { format: count } = new Intl.NumberFormat('en')`, which writes a count with a thousands separator.
- Changed: nothing; `cost.ts` also counts the calls that a partial sum covers.
- A fix to one copy is made in both. A third place moves it into `src/report/data-tables.ts` (#7663).

**The check that each experiment of a comparison has its own id (source code).**

- Places: `src/scoring/many-to-one-verdicts.ts` and `src/scoring/all-pairs-verdicts.ts` (#7746).
- Same: a set of the ids seen, and a `RangeError` "Two experiments have the id …: each experiment of a comparison has its own id" at the first id seen twice.
- Changed: `ManyToOneVerdicts` checks the baseline and the changes, `AllPairsVerdicts` the experiments.
- A fix to one copy is made in both. A third place moves it beside `IdentifiedExperiment`.

## Copies in test files

**A sample of a structured answer against its case (test data).**

- Places: `src/structured/report/field-diff.test.ts` and `src/structured/report/field-errors.test.ts`.
- Same: the `answered` sample of a real `Case` with an answer, and the run info.
- A third place moves it into a test fixture of `./structured`.

**The render check of a section over a log of calls (test code).**

- Places: `src/report/latency.test.ts` and `src/report/cost.test.ts` (split from one test of `CostAndLatency`, core ADR 0012, #7630).
- Same: the `test.each` of a log with new calls and a log with every answer replayed, which renders the section with `render` of `src/testing/render.ts` and checks the claim in the HTML, the Markdown heading and no NaN.
- Changed: the name of the section in the test's title, and each file's own `sample` builder.
- A fix to one copy is made in both. A third place moves it into `src/testing/`.

**The texts of a section's table (test code).**

- Places: `src/report/verdicts.test.ts` and `src/report/validity-gap.test.ts`.
- Same: `texts(section)`, the section's table from the file's own `table`, with each cell given as its text.
- Changed: the type of the section it takes.
- A fix to one copy is made in both. A third place moves it into `src/testing/`.

**A scripted paired comparison (test code).**

- Places: `src/report/verdicts.test.ts` and `src/scoring/many-to-one-verdicts.test.ts` (#7746; a scripted paired bootstrap until #7757).
- Same: 11 tests, `a`, `b` and 9 tests of no whole, so that the permutation test draws; and a `PairedComparison` whose `randomIndex` tells the bootstrap's calls (`n` = 11) from the permutation test's (`n` = 2). For the i-th verdict, the first `extreme[i]` bootstrap resamples are `[a, a, c, …, k]` and the others `[a, b, c, …, k]`, and the first `extreme[i]` permutation resamples swap no pair and the others swap every pair, so its p is 2 · (`extreme[i]` + 1) / (resamples + 1), at most 1. An untested verdict draws no swap, and the next verdict starts its swaps from 0.
- Changed: the many-to-one copy takes the number of resamples and counts the indices drawn; the verdicts copy fixes 999 resamples.
- A fix to one copy is made in both. A third place moves it into `src/testing/`.
