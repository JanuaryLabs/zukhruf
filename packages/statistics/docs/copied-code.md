# Copied code

This package keeps copies of source code of other packages, each listed below with its places.

## Copies in source files

**The confusion matrix of two lists of labels with the labels of the caller (source code).**

- Places: `@zukhruf/evals` `src/classification/class-counts.ts` (`ClassCounts`, its `#pairs` and `confusionMatrix()`) and `src/classification/confusion-matrix.ts` (`ConfusionMatrix`) (source), and `CohenKappa.of` of `src/agreement/cohen-kappa.ts` here (copy, zukhruf #7182, [ADR 0008](adr/0008-agreement-between-raters-and-rankings-follows-scikit-learn-krippendorff-and-scipy.md)).
- Same: `confusion_matrix(y_true, y_pred, labels=labels)` of scikit-learn: a row for each label of the first list and a column for each label of the second, in the order of the labels, and the count of each pair of labels.
- Changed: evals adds the weight of each answer into a map of maps, row by row, and has no matrix for answers with a set of classes (multilabel); it leaves out a pair with a label outside its class set, as scikit-learn does. The copy keeps a flat array of whole counts, row by row, and throws a `RangeError` for a label outside `labels`, because a pair left out changes kappa without a message (ADR 0008). `@zukhruf/evals` depends on this package, so this package cannot import evals' matrix.
- A fix to one copy is made in both, and the commit names both files. A third place moves the confusion matrix into `@zukhruf/statistics`, designed from scikit-learn's `confusion_matrix`, and `@zukhruf/evals` and `CohenKappa` use it.

**The polynomial evaluations of Cephes, `polevl` and `p1evl` (source code).**

- Places: `src/correlation/ndtr.ts` (source, zukhruf #7182, [ADR 0008](adr/0008-agreement-between-raters-and-rankings-follows-scikit-learn-krippendorff-and-scipy.md)) and `src/interval/ndtri.ts` (copy, zukhruf #8364, [ADR 0010](adr/0010-the-bca-interval-of-scipy-lives-here-and-reads-the-distribution-the-observed-statistic-and-the-jackknife.md)).
- Same: Horner's rule from the highest degree, and the same with a first coefficient of 1 that the array leaves out, as Cephes' `polevl.h` gives them.
- Changed: nothing; each file keeps its functions private beside the coefficients it reads.
- A fix to one copy is made in both, and the commit names both files. A third place moves them into one module of this package, such as `src/special/polevl.ts`, which each Cephes port imports.

**The test that values have no spread, numpy.allclose of each and the first (source code).**

- Places: `pairedEffectSize` of `@zukhruf/evals` `src/scoring/paired-comparison.ts` (source, MLflow's constant difference) and `noSpread` of `src/interval/bca-interval.ts` here (copy, zukhruf #8364, [ADR 0010](adr/0010-the-bca-interval-of-scipy-lives-here-and-reads-the-distribution-the-observed-statistic-and-the-jackknife.md)).
- Same: each value v and the first f pass `|v − f| <= 1e-12 + 1e-9·|f|`, numpy.allclose's rule with rtol 1e-9 and atol 1e-12, so floating-point noise in the last bits is no spread.
- Changed: the copy reads a list of numbers (a distribution or a jackknife); the source reads the delta-method terms of a verdict's tests. `@zukhruf/evals` depends on this package, so this package cannot import evals' test.
- A fix to one copy is made in both, and the commit names both files. A third place moves the test into one module of this package, designed from numpy.allclose's signature (rtol, atol), and both import it.
