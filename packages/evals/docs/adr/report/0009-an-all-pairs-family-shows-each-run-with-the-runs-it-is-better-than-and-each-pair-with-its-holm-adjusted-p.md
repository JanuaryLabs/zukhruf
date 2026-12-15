# An all-pairs family shows each run with the runs it is better than, and each pair with its Holm-adjusted p

Changed 2026-12-15 (#8363): the table of pairs also shows each pair's simultaneous interval in the Holm graph, after the Holm-adjusted p, and its difference column is labelled "difference, marginal interval" ([core ADR 0019](../0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md)).

Status: accepted (2026-12-10, #7795). Built in `src/report/all-pairs.ts`.

Decision-makers: the zukhruf implementer session of #7795 decided the shape from the source of ranx and PyTerrier below; the main session reviews it.

## Context

`AllPairsVerdicts` (core ADR 0013, point 10) compares every pair of k runs on one score and corrects the pairs that have a p with Holm, as one family. It returns one `PairVerdict` for each pair (i, j) with i < j in the order of the runs: the raw verdict of the second run against the first, the Holm-adjusted p and the result. `./report` had only `Verdicts`, which shows one change of a `ManyToOneVerdicts` family against its baseline, so an all-pairs comparison had no section.

Two leaders show the result of comparing many systems:

- **ranx** (`ranx/data_structures/report.py`, `Report.to_table`; `ranx/meta/compare.py`): one row for each run, one column for each metric, and the value of a run followed by a superscript letter for each run it is significantly better than (`get_superscript_for_table`: the pair is significant and the run's score is higher). The LaTeX caption names the test and the threshold ("Superscripts denote significant differences in paired Student's t-test with p ≤ 0.01"). `compare` tests each pair at `max_p` with no correction.
- **PyTerrier** (`pyterrier/_evaluation/_experiment.py` and `_rendering.py`): with `baseline=`, each system row gets, for each measure, the queries improved (`map +`) and degraded (`map -`) and the `map p-value`; with `correction='holm'` it adds `map reject` and `map p-value corrected` after the p-value. Several baselines suffix the columns with ` (vs <name>)` and correct all their p-values as one family.

ranx answers "which runs beat which" at a glance and needs one column per metric; it hides the p-values and the size of each difference. PyTerrier shows the p, the corrected p and the decision of each comparison, but as columns of a system row, one group for each baseline, which grows by k columns for k baselines.

## Decision

1. **One section, `AllPairs`, over the logs of the runs and the verdicts of one `AllPairsVerdicts`:** `new AllPairs(logs, { verdicts })`, as `new Verdicts(pair, { verdicts })`. The logs give each run's label and total; the verdicts give everything else. The logs must give the pairs of the verdicts, in their order: any other set of pairs is a `RangeError` that lists both.
2. **A table of the runs, from ranx:** `run`, the score's name, `better than`. Each row is a run in the order of the logs, its total, and the labels of the runs it is better than beyond chance (a pair whose result is better or worse after Holm), or a dash. One section holds one score, since `AllPairsVerdicts` has one, so a column in words takes the place of ranx's superscript letters, which exist to fit many metrics into one cell.
3. **A table of the pairs, from PyTerrier:** `run`, `against`, `difference`, `p`, `Holm-adjusted p`, `verdict`. One row for each pair, in the order of the verdicts, with the run that the difference is measured on first (the pair's second run), as `Verdicts` reads change − baseline. The verdict cell is the one `Verdicts` uses (better, worse, no difference, untested, with their tones), so a pair reads the same on both sections. An untested pair has dashes for its numbers. The column names Holm, as ranx's caption and PyTerrier's `correction` argument name the procedure.
4. **The claim** (report ADR 0002) leads with the family and lists each run that is better than another: "Beyond chance on nDCG@10, corrected for 3 pairs: unicode61 is better than bm25; porter is better than bm25; 1 pair with no difference". It names the family only when it holds more than one pair, counts the pairs with no difference and the untested pairs, reads "No difference beyond chance on …" when no pair passes, and "… is untested" when no pair has a p.
5. **No new primitive.** Two `Table`s and the existing tones show both views, and both renderers draw them.

## Considered Options

- **ranx's table alone.** It shows who wins, but not the difference, the p or the adjusted p of a pair, which the reader needs to see that a pair is near the threshold, and which #7795 asks for.
- **PyTerrier's columns per baseline.** Each run would be a baseline, so the table would grow to k groups of columns, most of them empty on the diagonal and repeated above it.
- **A k × k matrix of adjusted p-values**, as a post-hoc test table (scikit-posthocs). It shows one number per cell and repeats each pair twice; a table primitive with row headers would be a new primitive for one section.
- **Superscript letters, as ranx.** Letters need a key from letter to run and do not read in a screen reader; with one score per section the column has room for the labels.

## Consequences

- An all-pairs comparison gets a section with a claim, like a many-to-one comparison.
- A page that compares the runs on a second score adds a second `AllPairsVerdicts` and a second `AllPairs`; the renderer numbers the repeated id (report ADR 0008).
- `verdictCells`, `difference` and `total` moved from `verdicts.ts` to `data-tables.ts`, where both sections import them.
