# Each scorer declares whether a higher value is better

Tests changed on 2026-12-30 (#11984): "Unjudged in SampleAveraged declares higherIsBetter false" is gone from `measures.test.ts`. `higher-is-better.test.ts` still shows that a decorator declares the direction of its scorer.

Status: Accepted 2026-12-10 (backlog #7870).

Decision-makers: Ezz, on declaring the direction on the scorer, its name `higherIsBetter`, a required field, and `Unjudged` as `false` ("Declare it (Recommended)", AskUserQuestion, 2026-12-10); the zukhruf session of #7870, on `BrierScore` as `false`, on the direction of the decorators and on `MeanOf` refusing scorers of both directions, from the evidence below.

A `Scorer` gave a ratio and nothing else. For most scorers a higher value is a better answer: recall, nDCG, the F-measure. For some it is the other way: `Unjudged` counts the documents that the qrels do not grade, so fewer is better, and `BrierScore` is a loss. A host that compares two runs needs the direction, because `PairedComparison`, `ManyToOneVerdicts`, `AllPairsVerdicts` and the sections of `./report` read a `Score`, `{ name, higherIsBetter }`.

The scorer did not say it, so a host had to guess it from the class. retrieval-eval (#7864) refused `Unjudged` in a comparison design with `instanceof Unjudged`. Its own ADR 0002 avoids `instanceof`, because a declared file can load a second copy of the package. With two copies, `instanceof` misses, and a lower-is-better measure gives a backwards verdict without an error.

## Decision

Each `Scorer` declares its direction in `readonly higherIsBetter: boolean`. The field is required: an object without it is not a `Scorer`, so a scorer without a direction does not compile. A host reads the direction from the scorer, not from its class.

- `Unjudged` and `BrierScore` declare `false`.
- Each other scorer of the package declares `true`: `Precision`, `Recall`, `FBeta` and `F1`, `Penalty` and so each gate and `ShortfallPenalty`, `NormalizedDcg`, `AveragePrecision`, `ReciprocalRank`, `HitRate`, `BinaryPreference`, `InferredAveragePrecision`, `RequiredKeyRecall`, `TokenF1` and `TypePrecision`.
- `SampleAveraged` and `Penalized` declare the direction of their scorer. The mean of the values of a scorer, and a part multiplied by a factor, keep the direction of the value.
- `MeanOf` declares the direction that its scorers share. It refuses scorers of both directions with a `RangeError`: a mean of a value where higher is better and a value where lower is better is better in neither direction.

The name is the name that `Score` already uses, so one word means one thing across the package.

## Considered Options

- **The host checks the class (`instanceof Unjudged`).** It misses when the host loads a second copy of the package (#7864), and each host must keep a list of the lower-is-better classes, which a new scorer does not update.
- **An optional field that defaults to `true`, as scikit-learn's `make_scorer` does.** A host scorer that forgets the field reads as higher-is-better, so a loss gives a backwards verdict without an error. MLflow's `make_metric` has no default. A default would only keep old host scorers compiling, and the package keeps no old shape for its hosts.
- **An enum such as Optuna's `direction="maximize"`.** It is a second name for the same fact. `Score` already names it `higherIsBetter`.
- **A map from label to direction in the host.** The label is the host's, but the direction is a fact of the measure, so it belongs to the scorer; a map is a second place to keep in step.

## Consequences

Each host that implements a `Scorer`, as a class or as an object, adds the field. That is a breaking change of the core, released with this commit; the hosts add it when they take the release.

The package does not build a `Score` from a scorer: a `Score` names a label of a run log, and the host gives it. A host now builds it from the scorer it labels: `{ name: label, higherIsBetter: scorer.higherIsBetter }`.

Three places still read a value as if higher is better, and stay open for their own decision:

- `ScorerAssertion` of `./promptfoo` passes when the value reaches its threshold (`value >= threshold`).
- The score of a `ScorerSet` record is the mean of the values of its plain scorers, whatever their direction.
- `Penalized` lowers the part of its scorer, which makes a lower-is-better value look better.

## Confirmation

- Tests: `src/ranking/measures.test.ts` ("Unjudged declares higherIsBetter false", "Unjudged in SampleAveraged declares higherIsBetter false", and `true` for each other ranking measure), `src/classification/brier-score.test.ts` ("BrierScore is a loss, so it declares higherIsBetter false …"), `src/scorers/higher-is-better.test.ts` (the decorators declare the direction of their scorer; `MeanOf` refuses scorers of both directions). `npx nx run evals:test`: 1094 tests, 0 failed.
- scikit-learn 1.10.0, `sklearn/metrics/_scorer.py`: `make_scorer(score_func, *, response_method="predict", greater_is_better=True, **kwargs)` (line 678), `sign = 1 if greater_is_better else -1` (line 737), and `neg_brier_score_scorer = make_scorer(brier_score_loss, greater_is_better=False, response_method="predict_proba")` (lines 833-834).
- MLflow 3.18.1, `mlflow/models/evaluation/base.py`: `def make_metric(*, eval_fn, greater_is_better, name=None, …)` (lines 324-327): `greater_is_better` is keyword-only and has no default.
