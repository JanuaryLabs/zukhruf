# The package keeps the retrieval and reranking tasks only

Accepted on 2026-11-30 (#6112).

Decision-makers: Ezz chose the scope on 2026-11-30 ("option 1", backlog #6112) from three options: keep retrieval, delete the package, or keep all seven task families.

The package ported seven task families of MTEB 2.26.28: retrieval and reranking, pair classification, STS, clustering, classification, multilabel classification and regression. On 2026-11-27 Ezz decided that promptfoo runs every eval, mteb too (#6112). Only retrieval fits that runner: `@zukhruf/evals/ranking` scores the ranked list of each query as pytrec_eval 0.5.11 does, one promptfoo test for each query. The bootstrap of `@zukhruf/evals` resamples the tests of a run, and each test has a score of its own ([evals ADR 0010](../../../evals/docs/adr/0010-a-bootstrap-resamples-the-tests-of-a-run-and-recomputes-the-statistic-of-totals.md)). The six other families score a whole run in one step (a logistic regression on the training embeddings, Spearman over all pairs, the best threshold, k-means, r2), so no test of theirs has a score of its own. No package of this workspace or of the other repositories in `~/Desktop/experiments` imports `@zukhruf/mteb` (checked on 2026-11-30).

## Decision

The package keeps the retrieval and reranking tasks, and deletes the six other task families: their abstract tasks, evaluators, ported tasks, the ports of scikit-learn and SciPy that only they call (L-BFGS-B, logistic regression, linear regression, k-means, nearest neighbours, the iterative stratification), their tests and their fixtures.

For these six families, use Python MTEB 2.26.28. Commit 7da1ff6f of this repository holds their TypeScript ports, with their golden tests.

## Considered Options

- **Delete the package.** It also removes the reproduction of MTEB's retrieval scores in Node, which is the reason the package exists ([ADR 0001](./0001-the-package-is-a-port-of-mteb.md)).
- **Keep all seven families and move them onto promptfoo.** The six whole-run families have no runner in `@zukhruf/evals` and no consumer.
- **Keep retrieval and reranking.** This option was selected.

## Consequences

- The next step (#6112) moves retrieval onto promptfoo: the ranking measures of `@zukhruf/evals/ranking`, its paired bootstrap, its verdicts and its report take the place of this package's own copies, and the API of that step is reviewed before its code.
- `AbsTask` keeps its checks of the model: a task of a user that does not support cross-encoders still refuses one.
- `@zukhruf/mteb@0.4.0` stays on npm with the seven families (the unpublish of 2026-10-30, #3393, did not take effect).
- The package no longer depends on `@zukhruf/evals`, `cephes`, `ml-matrix` or `python-random`.

## Confirmation

- The deletion set is the closure of the six families' abstract tasks and ported tasks, less every file that a surviving file imports: 27 files and 5,373 lines first, then the names that only they used, found with the references of the TypeScript language service until none was left (`multilabelSubsampling`, `stratification.ts`, `sklearn-evaluator.ts`, `scipy.ts`, all of `sklearn.ts` except `auc`, `qcut`, `select`, `datasetFromDict`, `createDataloaderFromTexts`, `meanFloat32`, `meanAxis0Float32`, `corrcoef`).
- Tests: 634 of 634 before, 437 of 437 after. The test of `log` moved out of the clustering golden test into `src/dependencies/libm.golden.test.ts`, and its new `fixtures/libm/generate.py` gave the same 16384 values and the same misrounded integer (9170) as before.
- Mutations, each caught: `log` as `Math.log` (libm golden test), `auc` plus 1e-9 (the nAUC golden cases of `retrieval-metrics.golden.test.ts`), and the cross-encoder check of `AbsTask` turned off (`cross-encoder.golden.test.ts`).
