# Copied code

This package keeps one copy of its own code, the leaf classes of `FieldErrors` in `FieldDiff`, which has its own backlog item, and one copy of test data. It held copies of the knowledge of `@zukhruf/mteb` until mteb deleted its own (the next section).

## No longer copies of mteb

The paired bootstrap, the shell of the report page and the verdicts of `./report` are no longer copies (#6112 S2.4). mteb runs its evals on promptfoo, and its runner, its report (`@zukhruf/mteb/report`) and its paired bootstrap test (`pairedBootstrapTest`, `decide`) are deleted. This package holds the only copy of each:

- `PairedBootstrap`: the pairing of two runs by test id, `ALPHA` and `decide`, and the two-sided p-value ([ADR 0004](adr/0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md)). Backlog #4009 closes with no copy to extract.
- `HtmlRenderer`: the styles, the tooltip script, the escape and the number formats, and the page shell ([report ADR 0003](adr/report/0003-a-page-is-html-or-markdown-text-in-the-base-layer.md)). mteb's depth and queries views are `Cutoffs` and `TestScores` ([report ADR 0007](adr/report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md)).
- `Verdicts`: the primary score alone, Holm over the other scores ([report ADR 0004](adr/report/0004-a-summary-interval-bootstraps-the-statistic-of-the-score-and-verdicts-of-many-scores-are-corrected-with-holm.md), point 3). Backlog #6288 closes with no copy to extract.

## The leaf classes of FieldErrors

`FieldDiff` of `./structured` (`src/structured/report/field-diff.ts`) marks each leaf by the class that `FieldErrors` (`src/structured/report/field-errors.ts`) counts ([structured ADR 0014](adr/structured/0014-field-errors-have-five-classes-and-the-field-diff-pairs-items-as-the-scorer-pairs-them.md), points 2 and 5). The rule is in its second place, so it stays a copy (Rule of Three). A third place starts the extraction (backlog #6277); the three working copies then give its boundary. Until then, make each fix in both copies, and name both files in the commit.

**The leaf class: `FieldErrors.#leafClass` → `FieldDiff.#pair` and `FieldDiff.#leafClass`.**
Both class a leaf the same way: spurious when only the answer has it, missed when only the expected side has it, correct when the comparator of its field agrees, partial when the two sides disagree and share a word (`BagOfWords.of(...).shared(...).hits > 0`), and incorrect when they share none.
Changes: `FieldDiff.#pair` sorts out the leaves of one side, since their marks (`only-expected`, `only-actual`) hold the side, not a class, and `FieldDiff.#leafClass` takes a leaf with both sides (`BothSides`) and gives correct, partial or incorrect, the classes that have a mark of both sides (`agree`, `near`, `disagree`). So a pair of one side cannot have the mark of two sides.

### Not copied

The item classes of `FieldErrors` (`#itemClass`, `#isUnder`) are not copied: `FieldDiff` shows leaves, and a leaf of an unpaired item is on its own side by its own class. The comparison (`Comparer#compare`, `Comparison#leaves`) is the part both call, and its spec holds the null rule, so neither copies them.

## Copies in test files

**A sample of a structured answer against its case (test data).**

- Places: `src/structured/report/field-diff.test.ts` and `src/structured/report/field-errors.test.ts`.
- Same: the `answered` sample of a real `Case` with an answer, and the run info.
- A third place moves it into a test fixture of `./structured`.
