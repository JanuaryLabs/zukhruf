# A verdicts record carries its means, its effect size and its interval's method

Status: Accepted 2026-12-18 (zukhruf #8365). It changes [ADR 0004](./0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md) (a tested verdict's fields), [ADR 0019](./0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md) (point 6: what `JsonVerdicts` refuses) and [ranking ADR 0017](./ranking/0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md) (the `test` of a result); [ADR 0014](./0014-a-verdicts-p-comes-from-the-paired-permutation-test.md) stands.

Changed 2026-12-18 (#8364, [ADR 0023](./0023-the-marginal-and-simultaneous-interval-of-a-verdict-is-bca.md)): the marginal interval is BCa: `test.interval.method` is `'bca'`, which `compareRuns` fills from the `BcaInterval` that it gives every verdict (alpha 0.05, so `level` 0.95). Point 6: `JsonVerdicts` refuses `'percentile'` with a `SyntaxError` that says to compare the runs again, and any other method as one it does not know.

Amended 2026-12-25 (#10865): a refusal of what a file holds is a `RefusedDataError`; the checks of an argument keep their class.

Decision-makers: Ezz, on the ticket (#8365: the verdicts file self-contained, as MLflow's `ScorerComparison` and ranx's `Report` hold one; the effect size in the record only, not printed by a host's compare or the report); the zukhruf session of #8365, on the names, the union and the JSON.

## Context

A `TestedVerdict` held its counts, `difference` (the observed change − baseline and its marginal interval), `p`, `smallestP`, `resamples` and `nResamples`. A reader of a verdicts file could not tell the two runs' values of the measure, only their difference; could not tell how large the difference is against its spread across the tests; and could not tell what the interval is, since the file did not name its method, its level or its quantile rule. Two hosts of the record each worked the run means out again: `RiskAwareDecision` from `Experiment#total` of each experiment, and the `Verdicts` section of the report from the same totals.

The leaders hold all three in the record:

- MLflow 3.18's `ScorerComparison` (`mlflow/genai/evaluation/comparison/entities.py`, lines 52-69) carries `baseline_mean`, `candidate_mean`, `diff`, `ci_low`, `ci_high`, `p_value` and `effect_size`. `paired_comparison.py` computes `effect_size` as `diff / std`, with `std = deltas.std(ddof=1)` of the paired deltas, and reads deltas that are `numpy.allclose` to the first (rtol 1e-9, atol 1e-12) as constant, with no variance: there `std` is 0 and `effect_size` is NaN (lines 59-63 and 94).
- Sakai, "Statistical reform in information retrieval?", SIGIR Forum 48(1), 2014, §3.1.2: the effect size of a paired comparison of two systems is the mean of the per-topic differences over their sample standard deviation.
- Deng, Knoblich and Lu, "Applying the Delta Method in Metric Analytics: A Practical Guide with Novel Ideas", KDD 2018: the variance of a ratio metric Σn / Σd is that of its linearized per-unit terms (n − R·d) / d̄, with R = Σn / Σd and d̄ = Σd / units.
- `scipy.stats.bootstrap` names an interval by its `method` (`'percentile'`, `'basic'`, `'BCa'`) and its `confidence_level`; NumPy names a quantile rule by the `method=` of `numpy.quantile`.

## Decision

1. **A tested verdict carries `means: { baseline, change }`**: the ratio of sums of the name over the paired tests on each side, the two quotients whose difference `PairedComparison` already took as the observed statistic. So `means.change − means.baseline` is `difference.observed` to the last bit. An untested verdict carries none: it has no observed difference, and a mean of one side alone is not a fact of the comparison.
2. **A tested verdict carries `effectSize`**: its own statistic, `difference.observed` (the ratio-of-sums difference, change − baseline), over the sample standard deviation (`std` of `@zukhruf/statistics` with ddof 1, which gives NumPy's bits) of the tests' delta-method terms (Deng, Knoblich and Lu 2018). For each side, with the part n and the whole d of each test's unit (its epochs' mean times its weight), R its ratio of sums and d̄ = Σd / tests, a test's term is (n − R·d) / d̄; the test's term is the change's minus the baseline's. A test with no whole has d = 0, as it adds nothing to the wholes. When every test has weight 1 and whole 1 the terms are the per-test differences less their mean, and the effect size is Sakai's paired effect size and MLflow's `effect_size`, d̄ / s of the differences. Its sign is the sign of `difference.observed`, whatever the weights, the wholes or the direction of the name: the per-test quotients' mean that Sakai standardizes is another statistic, which with unequal weights or wholes can have the other sign (#8365 review).
3. **When the deviation is 0 the ratio has no value, and the type says so.** `EffectSize` is `{ kind: 'standardized', value } | { kind: 'constant', difference }`. The terms are constant when each is `numpy.allclose` to the first, as MLflow reads constant differences; then `difference` is `difference.observed`. It is read before the deviation: a mean of equal values can round, so a deviation of pure noise would give a huge, meaningless ratio. No NaN, no Infinity, no null, no optional field.
4. **The comparison's `test` names its marginal interval once**: `interval: { method: 'percentile', level, quantile }`, the `method` and `confidence_level` of `scipy.stats.bootstrap` and the `method=` of `numpy.quantile`. `compareRuns` fills it from the `PercentileInterval` that it gives every verdict (`level`, 0.95) and from that interval's quantile method (`QuantileMethod#name`, `'linear'`). `QuantileMethod` of `@zukhruf/statistics` gains `name`, typed as NumPy's 13 method names (`QuantileMethodName`, listed at run time as `quantileMethodNames`): the name is a fact of the quantile domain. The declaration a host writes (`Declared`) does not change; the result's `test` is `ComparisonTest`, the declared resamples and seed with the interval.
5. **The record's readers read the means from it.** `RiskAwareDecision` takes a tested measure's baseline and change from the verdict, where it called `Experiment#total` on each experiment; the report's `Verdicts` table shows a tested score's means from its verdict, so the row's two values differ by its difference. An untested score's row still shows each run's `total`: its verdict has no means (point 1), and a field that only a tested verdict can fill does not go on `UntestedVerdict`.
6. **`JsonVerdicts` writes and reads them, and refuses a file without them.** A `test` with no `interval`, or a tested verdict with no `means` or no `effectSize`, is a file written before this ADR: `parse` refuses it with a `SyntaxError` that says to compare the runs again, as it refuses one with no `smallestP` or `simultaneous`. It also refuses means whose difference is not the observed one, an effect size of another kind, a method other than `'percentile'`, a level outside (0, 1) and a quantile that NumPy does not name. No old file is read.

## Considered Options

- **`effectSize: number | null`, or NaN, as MLflow writes it.** A null or a NaN that means "every test moved by the same amount" is filler, and NaN is not JSON. The union says what happened and keeps the amount.
- **Exact equality for the constant kind.** Differences such as 0.2 − 0.1 and 0.3 − 0.2 differ only in their last bits; exact equality would give a standardized size near 10^16. MLflow's tolerance is the leader's answer to the same noise.
- **Flat `baseline` and `change` on the verdict, as `RiskAwareDecision`'s outcomes hold them.** In a family, `baseline` and `change` already name the runs (`ChangeVerdicts`), so a number under the same key would read as a run; `means` groups the two values.
- **The interval spec on each verdict.** Every verdict of a comparison has the same interval: one spec on the `test` says it once, as ranx's `Report` states its test once.
- **Add the interval to `Declared['test']`.** The host does not choose the interval; `compareRuns` does. Putting it in the declaration would ask every host to repeat a constant.
- **Keep the report's means from `Experiment#total`.** `pairTests` requires the same tests on both sides, so the totals and the verdict's means are the same ratios of sums, up to the order in which the change's tests are added; the verdict's are the ones whose difference the row shows.

## Consequences

- Every verdicts file written before this change is refused; compare the runs again to write it (the scores are kept, so no paid call is needed).
- A host that prints a comparison may show the means; the effect size is in the record only (Ezz, #8365).
- `@zukhruf/statistics` exports `QuantileMethodName` and `quantileMethodNames`, and a subclass of `QuantileMethod` names its method.

## Confirmation

- `src/scoring/paired-comparison.test.ts`: the means are each experiment's ratio of sums, and change − baseline is the observed difference; with weight 1 and whole 1 the effect size is Sakai's d̄ / s (ddof 1) for either direction and negated when the runs swap; with unequal weights it has the sign of the observed difference and the result, and equals a hand-worked delta-method case; constant differences, ties and differences equal up to floating-point noise give the constant kind with the observed difference, and terms within atol 1e-12 of each other are constant while terms just beyond it are standardized.
- `src/scoring/paired-comparison.golden.test.ts`: the means and the effect size of each case are NumPy's to the last bit (`fixtures/paired-comparison/generate.py`).
- `src/ranking/compare-runs.test.ts`: the result's `test` names the percentile interval at 0.95 with the linear quantile.
- `src/ranking/json-verdicts.test.ts`: the round trip keeps every new field; a file with no means, no effect size or no `test.interval` is refused with the "compare the runs again" `SyntaxError`, and so is each malformed value.
- `statistics/src/quantile/quantile-method.golden.test.ts`: each method's name is the `method=` whose values it gives.
