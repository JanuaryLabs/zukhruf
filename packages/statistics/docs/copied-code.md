# Copied code

This package keeps copies of source code of other packages, each listed below with its places.

## Copies in source files

**The confusion matrix of two lists of labels with the labels of the caller (source code).**

- Places: `@zukhruf/evals` `src/classification/class-counts.ts` (`ClassCounts`, its `#pairs` and `confusionMatrix()`) and `src/classification/confusion-matrix.ts` (`ConfusionMatrix`) (source), and `CohenKappa.of` of `src/agreement/cohen-kappa.ts` here (copy, zukhruf #7182, [ADR 0008](adr/0008-agreement-between-raters-and-rankings-follows-scikit-learn-krippendorff-and-scipy.md)).
- Same: `confusion_matrix(y_true, y_pred, labels=labels)` of scikit-learn: a row for each label of the first list and a column for each label of the second, in the order of the labels, and the count of each pair of labels.
- Changed: evals adds the weight of each answer into a map of maps, row by row, and has no matrix for answers with a set of classes (multilabel); it leaves out a pair with a label outside its class set, as scikit-learn does. The copy keeps a flat array of whole counts, row by row, and throws a `RangeError` for a label outside `labels`, because a pair left out changes kappa without a message (ADR 0008). `@zukhruf/evals` depends on this package, so this package cannot import evals' matrix.
- A fix to one copy is made in both, and the commit names both files. A third place moves the confusion matrix into `@zukhruf/statistics`, designed from scikit-learn's `confusion_matrix`, and `@zukhruf/evals` and `CohenKappa` use it.
