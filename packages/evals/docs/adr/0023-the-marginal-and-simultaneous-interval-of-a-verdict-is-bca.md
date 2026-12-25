# The marginal and the simultaneous interval of a verdict is BCa

Status: Accepted 2026-12-18 (zukhruf #8364, capricious #8014 Tier 3 change 16). It changes [ADR 0004](./0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md) (the interval of a verdict), [ADR 0019](./0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md) (the cut of a hypothesis) and [ADR 0022](./0022-a-verdicts-record-carries-its-means-its-effect-size-and-its-intervals-method.md) (point 4: the interval's `method`); [ADR 0014](./0014-a-verdicts-p-comes-from-the-paired-permutation-test.md) stands.

Changed 2026-12-18 (#8364, review): point 3 reads "no spread" with numpy.allclose, a jackknife with no spread or fewer than two values gives the bias-corrected interval, and only an observed difference beyond every resample leaves a verdict untested by its interval; point 5 gives a decision's record the same `interval`.

Amended 2026-12-25 (#10865): a refusal of what a file holds is a `RefusedDataError`; the checks of an argument keep their class.

Decision-makers: Ezz (2026-12-18: BCa is the default marginal interval of a paired comparison, with no option, as `scipy.stats.bootstrap`'s default `method='BCa'` and MLflow's `compare_evaluations`); the zukhruf session of #8364, on the jackknife and the untested cases.

## Context

A tested verdict's `difference` held the 95% percentile interval of the paired bootstrap, and a family cut the same distribution at a hypothesis's local level for its simultaneous interval (ADR 0019). The percentile interval is first-order accurate; BCa (Efron 1987) corrects the bias and the skew of the distribution and is second-order accurate, and it is the default of `scipy.stats.bootstrap`. `BcaInterval` of `@zukhruf/statistics` gives SciPy 1.18.0's BCa interval (statistics ADR 0010).

## Decision

1. **`PairedComparison` takes a `BcaInterval`**, and `compareRuns` and `decideRuns` give it the 95% one (`alpha` 0.05) with numpy's linear quantile. The estimate is the bootstrap distribution of the ratio-of-sums difference, the observed difference, and its jackknife: the difference with one test left out, for each paired test in order, as a paired `scipy.stats.bootstrap` leaves out one pair. A test whose leaving out leaves an experiment with no whole has no jackknife difference and is left out of the jackknife, as a bootstrap resample with no difference is left out of the distribution (#6267).
2. **The simultaneous interval is the same BCa interval cut at the hypothesis's local level** (`BcaConfidenceInterval#atAlpha` through `Drawn#cut`), with the same bias, acceleration and quantile method. `RiskAwareDecision` reads its one-sided bounds from the same cut, so one interval method holds across the comparisons of the package.
3. **A verdict whose BCa interval has no value is untested**, and only an observed difference that lies beyond every resample (z0 infinite) leaves it with none (statistics ADR 0010). A search of 17,310 small comparisons with spread (2 to 6 tests, wholes 0 to 3) found no such case, so the route stays typed but is not reached in practice. The other untested routes are those of the percentile interval: fewer than two tests, no bootstrap resample kept, no whole on either side, no permutation resample kept.
   - "No spread" is `numpy.allclose` (rtol 1e-9, atol 1e-12), the rule `pairedEffectSize` already reads a constant difference with. A ratio of sums whose terms are equal in exact arithmetic carries floating-point noise in its last bits: a constant-rate win (baseline 0.5·w / w, change 0.7·w / w on each of 100 tests, wholes 1 to 19) was untested with `===` though all 100 tests improved at p = 0.001, and is `better` now. A distribution of one value c, up to noise, gives [c, c], so two equal runs stay a tested, inconclusive verdict with the interval [0, 0].
   - A jackknife with no spread has the acceleration 0, the bias-corrected interval, not none: it shows no skew to correct. So does a jackknife of fewer than two values, which rule 1 leaves when one of two tests holds a side's only whole: the verdict is tested (it cannot reject at n = 2, p ≥ 0.5, so it is inconclusive), not untested.
4. **The record names it**: `test.interval.method` is `'bca'` (`MarginalInterval`). `JsonVerdicts` refuses `'percentile'` with a `SyntaxError` that says to compare the runs again, and any other method as one it does not know. No old file is read.
5. **A decision's record names it too**: `DecisionResult.test` carries the same `interval: MarginalInterval` as `ComparisonTest`, `decideRuns` writes it, and `JsonDecision` refuses a missing or `'percentile'` interval with a `SyntaxError` that says to decide the runs again, as `JsonVerdicts` does (zukhruf #9179).
6. **`Bootstrap`, the interval of one experiment, is not changed**: its caller gives the method (structured ADR 0010), and a single-experiment interval is not a verdict.

## Considered Options

- **An option between percentile and BCa.** Ezz chose no option: one method for every verdict, so two records always compare.
- **An untested verdict when the jackknife has no spread or fewer than two values**, as SciPy's NaN. Equality decided by floating-point noise made a clear win untested, and a jackknife with no skew has a known acceleration, 0.
- **An untested verdict when a test cannot be left out.** It would make every comparison with one test that holds all the wholes untested, though its distribution may be one value, whose interval needs no jackknife.

## Consequences

- Every verdicts and decision file written before this change is refused; compare or decide the runs again (the scores are kept, so no paid call is needed).
- The golden fixture of `PairedComparison` takes SciPy 1.18.0's `_bca_interval` levels and numpy's linear quantiles; only the `low` and `high` of each verdict moved.
- Tests built on percentile intervals moved with it: the guardrail of `decideRuns` that rejects alone loses on 13 queries of 40, not 12 (with 12 the high end of its 90% BCa interval is 0), and the two changes whose simultaneous interval is wider than the marginal one draw 5 extreme resamples of 81, not 2.
