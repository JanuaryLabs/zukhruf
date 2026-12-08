# Copied code

This package keeps copies of source code and of test code and data, each listed below with its places. The leaf classes of `FieldErrors` and `FieldDiff` are no copy since the walk gives each leaf pair its scoring category ([structured ADR 0017](adr/structured/0017-the-walk-gives-each-leaf-pair-its-muc-5-scoring-category-and-nearness-is-a-comparator-of-each-field.md), #6277). It held copies of the knowledge of `@zukhruf/mteb` until mteb deleted its own (the next section).

## No longer copies of mteb

The paired bootstrap, the shell of the report page and the verdicts of many scores are no longer copies (#6112 S2.4). mteb runs its evals on promptfoo, and its runner, its report (`@zukhruf/mteb/report`) and its paired bootstrap test (`pairedBootstrapTest`, `decide`) are deleted. This package holds the only copy of each:

- `PairedBootstrap`: the pairing of two runs by test id, `ALPHA` and `decide`, and the two-sided p-value ([ADR 0004](adr/0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md)). Backlog #4009 closes with no copy to extract.
- `HtmlRenderer`: the styles, the tooltip script, the escape and the number formats, and the page shell ([report ADR 0003](adr/report/0003-a-page-is-html-or-markdown-text-in-the-base-layer.md)). mteb's depth and queries views are `Cutoffs` and `TestScores` ([report ADR 0007](adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md)).
- `PairedVerdicts` of the core (since #7631; `Verdicts` of `./report` renders its verdicts): the primary score alone, Holm over the other scores ([report ADR 0004](adr/report/0004-a-summary-interval-bootstraps-the-statistic-of-the-score-and-verdicts-of-many-scores-are-corrected-with-holm.md), point 3). Backlog #6288 closes with no copy to extract.

## Copies in source files

**The count format of a report section (source code).**

- Places: `src/report/cost.ts` and `src/report/latency.ts` (split from `CostAndLatency`, core ADR 0012, #7630).
- Same: `const { format: count } = new Intl.NumberFormat('en')`, which writes a count with a thousands separator.
- Changed: nothing; `cost.ts` also counts the calls that a partial sum covers.
- A fix to one copy is made in both. A third place moves it into `src/report/data-tables.ts` (#7663).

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
