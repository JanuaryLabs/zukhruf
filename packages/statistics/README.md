# @zukhruf/statistics

The percentile and the BCa bootstrap interval, the paired permutation test of SciPy, the quantile methods of NumPy, the Holm correction and ordinary least squares of statsmodels, the graphical multiple tests of graphicalMCP, the agreement statistics of scikit-learn, krippendorff and SciPy (Cohen's kappa, Krippendorff's alpha and Kendall's tau-b), and `numpy.sum`, `numpy.mean`, `numpy.nanmean` and `numpy.std` in JavaScript, to the last bit. Two results are not to the last bit. The asymptotic p-value of tau-b is within 4 ULP of SciPy's, because V8's `Math.exp` and the C library's `exp` differ in the last bits. Ordinary least squares follows statsmodels' `OLS` within a relative 1e-9, as its QR is not LAPACK's. Use it when a TypeScript eval must give the same interval as a Python program, such as the summary of a benchmark or the comparison of two models, or the same agreement, such as the agreement of an LLM judge with the grades of a person.

The package is public on npm. Until 2026-11-07 it was private and reached through a workspace path (ADR 0001); it became public with `@zukhruf/evals`, which depends on it (backlog #3888).

## Use it

```ts
import { Random } from 'python-random';

import {
  IidBootstrap,
  Linear,
  PercentileInterval,
  mean,
  nanmean,
  sum,
} from '@zukhruf/statistics';

const random = new Random(42);
const bootstrap = new IidBootstrap({
  nResamples: 1000,
  randomIndex: (n) => random.randrange(n),
});
const interval = bootstrap.interval(
  scores,
  (resample) =>
    resample.reduce((sum, score) => sum + score, 0) / resample.length,
  new PercentileInterval({ low: 0.025, high: 0.975, method: new Linear() }),
);
interval.low; // the 2.5% quantile of the 1000 means, as numpy.percentile
interval.isAbove(0); // true when the whole interval lies above 0

new Linear().of([1, 2, 3, 4], 0.5); // 2.5, as numpy.quantile(a, 0.5)
sum([0.1, 0.2, 0.3]); // 0.6000000000000001, as numpy.sum(a)
mean([1, 2, 3, 4]); // 2.5, as numpy.mean(a)
nanmean([1, NaN, 3]); // 2, as numpy.nanmean(a)
```

| Export                     | NumPy, SciPy or arch                                                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sum`                      | `numpy.sum` of a 1-D float64 array                                                             | The pairwise sum of NumPy: blocks of up to 128 values in 8 accumulators, and two halves for more values. It starts from 0, so values of −0 give 0. No values give 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `addReduceat`              | `numpy.add.reduceat` of a 1-D float64 array for increasing starts                              | Each segment is its first value plus the pairwise sum of the rest, and the last runs to the end. A start outside the values is a `RangeError`, where NumPy raises an `IndexError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `mean`                     | `numpy.mean` of a 1-D float64 array                                                            | `sum` divided by the number of values. No values give NaN.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `nanmean`                  | `numpy.nanmean` of a 1-D float64 array                                                         | Each NaN becomes 0, `sum` adds all the values, and the sum is divided by the number of values that are not NaN. A `mean` of only the values that are not NaN can give other last bits. No values, or only NaN values, give NaN.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `std`                      | `numpy.std` of a 1-D float64 array, with its `ddof`                                            | The square root of the `sum` of the squared deviations from the `mean`, divided by n − `ddof`. `ddof` is 0 by default (the population standard deviation), and `ddof: 1` gives the sample standard deviation. No values give NaN. A `ddof` of n or more divides by 0: NaN or Infinity, as NumPy gives them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `QuantileMethod`           | the `method` of `numpy.quantile`                                                               | A rule that gives the value at the quantile `q` of sorted values: `of(sorted, q)`, and its `name`, the `method=` string of `numpy.quantile` (`QuantileMethodName`, one of `quantileMethodNames`). `q` is from 0 to 1. A `q` out of that range, or no values, throws a `RangeError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Lower`                    | `method='lower'`                                                                               | The value at the index `floor((n − 1)q)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `Higher`                   | `method='higher'`                                                                              | The value at the index `ceil((n − 1)q)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Linear`                   | `method='linear'`, the default of NumPy                                                        | The line between the two values around the index `(n − 1)q`, computed as NumPy's `_lerp` computes it, so the bits are NumPy's. d3-array's `quantileSorted` gives other bits for 1 value of 10.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `InvertedCdf`              | `method='inverted_cdf'`                                                                        | The nearest rank: the value at the index `ceil(nq) − 1`, and the first value when `q` is 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ConfidenceInterval`       | the `ConfidenceInterval` of `scipy.stats.bootstrap`                                            | `low` and `high`. `isAbove(value)` is true when `low > value`, and `isBelow(value)` is true when `high < value`: the whole interval lies on one side of the value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DifferenceInterval`       | the `ConfidenceInterval` of `scipy.stats.bootstrap`, with the observed statistic               | A `ConfidenceInterval` of (change − baseline) with `observed`: the difference that the data gives. `new DifferenceInterval(low, high, observed)` makes one. It is data only: it has no verdict. The `Interval` of relevance-filtering and the `Interval` of event-detection hold the same three values. `@zukhruf/evals` gives it in each verdict of two runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ConfidenceIntervalMethod` | the `method` of `scipy.stats.bootstrap`                                                        | A rule that gives the confidence interval of a bootstrap distribution: `of(distribution)`, and states its `level`, the share of the distribution that the interval covers, such as 0.95 (`confidence_level` of SciPy). `PercentileInterval` is one. A caller with a rule of its own writes another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PercentileInterval`       | `method='percentile'` of `scipy.stats.bootstrap`                                               | The `low` and the `high` quantile of a bootstrap distribution, both read with one quantile method, as `numpy.percentile` reads them. It sorts a copy, so the distribution does not change. Its `level` is `high` minus `low`. `atAlpha(alpha)` gives the interval of the same quantile method at the level 1 − alpha, alpha / 2 in each tail, such as the interval of one hypothesis at its local level (ADR 0007).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `BcaInterval`              | `method='BCa'` of `scipy.stats.bootstrap`, the default                                         | The bias-corrected and accelerated interval of a `BcaEstimate`: `{ distribution, observed, jackknife }`, the bootstrap distribution, the statistic of the data and the statistic with each item left out, as SciPy's `_bca_interval` reads them. `new BcaInterval({ alpha, method })` reads both quantiles with one quantile method from a sorted copy; `level` is 1 − alpha. `of` gives a `BcaConfidenceInterval`, whose `atAlpha(alpha)` cuts the same estimate at another alpha, such as one hypothesis at its local level (ADR 0007), or `undefined` where the observed statistic lies beyond every resample (z0 infinite). "No spread" is numpy.allclose (rtol 1e-9, atol 1e-12): a distribution with no spread gives [c, c], and a jackknife with no spread or fewer than two values has a = 0, the bias-corrected interval (ADR 0010). |
| `IidBootstrap`             | `arch.bootstrap.IIDBootstrap`; `n_resamples` and `bootstrap_distribution` of SciPy             | Draws `nResamples` resamples of the data, with replacement. `distribution(data, statistic)` gives the statistic of each resample that has one: a statistic that gives `undefined` for a resample, such as a ratio whose resample has no whole, leaves that resample out, as R boot's `boot.ci` keeps only the finite statistics. `interval(data, statistic, method)` gives the `BootstrapInterval` that a `ConfidenceIntervalMethod` reads from that distribution, with `resamples`, the count it kept, and `nResamples`; when no resample has a value it is `undefined`, and a statistic that always gives a number always gives an interval. Data with no items throws a `RangeError`.                                                                                                                                                      |
| `PairedPermutation`        | `scipy.stats.permutation_test` with `permutation_type='samples'` and `alternative='two-sided'` | Tests whether two samples paired by index differ. `test(x, y, statistic)` swaps x[i] and y[i] in each resample, or keeps them, and gives the observed `statistic`, the two-sided `p` and the `nullDistribution`, as SciPy 1.18.0 gives them, and `smallestP`, the smallest `p` the test could give for these pairs. When 2^n is at most `nResamples`, it takes every swap pattern and draws nothing. A resample whose statistic is `undefined` is left out, and the count it kept divides `p`.                                                                                                                                                                                                                                                                                                                                                |
| `GraphicalBonferroni`      | `graph_test_shortcut` of R's graphicalMCP 0.3.1                                                | The graphical procedure of Bretz et al. (2009) with weighted Bonferroni tests. `new GraphicalBonferroni({ weights, transitions })` checks the graph as `graph_create` does and keeps a copy; `adjust(pValues)` gives the adjusted p-value of each hypothesis (Bretz et al. 2011), to the last bit of graphicalMCP; `test(pValues, { alpha })` also gives graphicalMCP's `rejected`, and the local level of each hypothesis that `simConfint` of gMCP 0.8-17 takes for its simultaneous confidence intervals. A hypothesis whose weight stays 0 gets 1.                                                                                                                                                                                                                                                                                        |
| `CohenKappa`               | `sklearn.metrics.cohen_kappa_score` of scikit-learn 1.10.0, with `labels` and `weights`        | Cohen's kappa of two raters. `new CohenKappa({ labels, weights })` takes the labels a rater can give, in their order, and the `KappaWeights`; `of(first, second)` gives the kappa of the labels of two raters, paired by index, or `undefined` when both raters give one and the same label (ADR 0008).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `KappaWeights`             | the `weights` of `cohen_kappa_score`                                                           | The weight of each disagreement: `weight(row, column)` at the index of two labels, 0 on the diagonal. `Unweighted` (`None`), `LinearWeights` (`"linear"`, the distance of the two indices) and `QuadraticWeights` (`"quadratic"`, its square) are the weights of scikit-learn. A caller with weights of its own writes another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `KrippendorffAlpha`        | `krippendorff.alpha` of the krippendorff package 0.9.0, with `value_domain`                    | Krippendorff's alpha of several raters, with missing values. `new KrippendorffAlpha({ domain, metric })` takes the values a rater can give, in their order, and the `DistanceMetric`; `of(data)` takes one row for each rater and one column for each unit, `undefined` where a rater gives no value, and gives the alpha, or `undefined` when no unit has two values or every pairable value is the same.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DistanceMetric`           | the `level_of_measurement` of `krippendorff.alpha`                                             | The squared distances of the values of the domain: `distances(domain, counts)`, where `counts` is the number of pairable values of each value. `NominalMetric` (`"nominal"`), `OrdinalMetric` (`"ordinal"`) and `IntervalMetric` (`"interval"`, numbers only) are the metrics of krippendorff. A caller with a metric of its own writes another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `kendallTauB`              | `scipy.stats.kendalltau` of SciPy 1.18.0, with its defaults                                    | Kendall's tau-b of two lists paired by index, with ties, and its two-sided p-value: exact when no value is tied and n ≤ 33 or at most one pair is out of order, asymptotic otherwise, as `method="auto"` chooses. The statistic and the exact p-value are SciPy's to the last bit; the asymptotic p-value is within 4 ULP, because V8's `Math.exp` and the C library's `exp` differ in the last bits. `undefined` when x or y has one value only, or there are fewer than two pairs.                                                                                                                                                                                                                                                                                                                                                          |

The random generator is an input. `randomIndex(n)` gives an index from 0 to n − 1. Each item of a resample takes one call, in order, resample by resample, as a Python loop over the same generator does. So `(n) => random.randrange(n)` of python-random draws as CPython's `random.Random`, and a port of NumPy's `default_rng` draws as `integers(0, n, n)` when it draws one index for each call. An index out of range throws a `RangeError`.

These parts stay with each caller, because each caller has its own rule:

- the random generators: python-random is on npm, and the NumPy generators are in `@zukhruf/random`. Each caller gives `randomIndex`;
- a stratified bootstrap (relevance-filtering) and a block bootstrap (`@zukhruf/event-detection`): they draw their own resamples and give their distribution to `PercentileInterval`;
- an interval with a rule of its own at each end, such as the `lower` method at the low end and the `higher` method at the high end of the Structured Output Benchmark: its caller writes it as a `ConfidenceIntervalMethod`;
- a verdict, such as "better" when the interval of a difference lies above 0 or the `p` of `PairedPermutation` is below a level: each caller builds its rule from `isAbove`, `isBelow` and `p`.

## Give the standard deviation that NumPy gives

`std(values)` gives the value of `numpy.std(a)`, to the last bit. It adds the values and the squared deviations in the pairwise order of NumPy, so a large mean with small deviations gives the same bits as NumPy. Give `ddof` as NumPy names it:

```ts
import { std } from '@zukhruf/statistics';

std([1, 2, 3, 4]); // 1.118033988749895, as numpy.std(a)
std([1, 2, 3, 4], { ddof: 1 }); // 1.2909944487358056, as numpy.std(a, ddof=1)
```

## Test whether two paired samples differ

Two runs score the same queries, and you want to know whether the difference of their scores is real. The paired permutation test answers this question. When the two runs are the same, the labels of each pair do not matter. So each resample swaps the two scores of each pair, or keeps them, and computes the statistic again. `p` is the share of resamples whose statistic is at least as far out as the observed one, on each side, times 2. Urbano et al. (SIGIR 2019) and Smucker et al. (CIKM 2007) recommend this test for IR evaluation (ADR 0006).

```ts
import { Random } from 'python-random';

import { PairedPermutation, mean } from '@zukhruf/statistics';

const baseline = [0.52, 0.41, 0.5, 0.73, 0.2, 0.61, 0.38, 0.9, 0.11, 0.47];
const change = [0.71, 0.33, 0.58, 0.92, 0.14, 0.66, 0.49, 0.87, 0.25, 0.6];
const random = new Random(42);
const permutation = new PairedPermutation({
  nResamples: 9999,
  randomIndex: (n) => random.randrange(n),
});
const result = permutation.test(change, baseline, (x, y) => mean(x) - mean(y));
result.statistic; // 0.07199999999999995
result.p; // 0.056640625, as scipy.stats.permutation_test gives
result.nullDistribution.length; // 1024: every swap pattern of 10 pairs
result.smallestP; // 0.001953125: 2 / 2^10, the p of the most extreme arrangement
```

`PairedPermutation` follows `scipy.stats.permutation_test(data, statistic, permutation_type='samples', alternative='two-sided', n_resamples=nResamples)` of SciPy 1.18.0:

- When 2^n is at most `nResamples`, the null distribution is every one of the 2^n swap patterns, the pattern with no swap included, in SciPy's order. `randomIndex` gives nothing, and the result is SciPy's to the last bit.
- Else each of the `nResamples` resamples draws `randomIndex(2)` for each pair, in order, and 1 swaps the pair. The observed statistic counts as one more resample, so `p` is never 0: it is (count + 1) / (`nResamples` + 1) on each side (Phipson and Smyth 2010).
- A value of the null distribution within 100 machine epsilons of the observed statistic, relative to it, counts as equal to it. Float error can make two values that are equal in exact arithmetic differ in the last bits.
- `p` is 2 times the smaller of the two one-sided shares, capped at 1. An observed statistic of NaN gives a `p` of NaN.
- A statistic that gives `undefined` for a resample leaves that resample out, as `IidBootstrap` does, and the count it kept divides `p` in place of `nResamples`. SciPy keeps a NaN there in its count. When the observed statistic is `undefined`, or no resample has a statistic, `test` gives `undefined`. A statistic that always gives a number always gives a result.
- `smallestP` is the smallest `p` the test could give for these pairs, whatever their arrangement, by the same rule as `p`. With every swap pattern, each arrangement of the pairs has the same null distribution, so it is the `p` of its highest or lowest value, whichever is smaller: 2 / 2^n with no ties, and more when a pair of equal values or another tie repeats the extreme. When the patterns are drawn, it is the `p` of an observed value beyond every drawn one: 2 / (kept + 1), capped at 1. A null distribution of NaN only gives NaN. SciPy's result has no such field; `src/fixtures/permutation/generate.py` records SciPy's `pvalue` for the most extreme arrangement of each exact case. When `smallestP` is above a level, the test cannot reject at that level, however large the difference.

The statistic is any function of the two samples, such as a ratio of sums, which a t-test cannot test. For the paired t-test of a difference of means, use `@stdlib/stats-ttest`.

## Adjust the p-values of many tests

When one run tests many hypotheses, such as each score of a comparison of two models, some test passes a level by chance alone. A `MultipleTestCorrection` adjusts the p-values of the family, so that each test can read its adjusted p-value against the level (Strategy, ADR 0003). `Holm` gives the values of `multipletests(p, method="holm")[1]` of statsmodels 0.15.0, to the last bit, in the order of the p-values that you give it:

```ts
import { Holm } from '@zukhruf/statistics';

new Holm().adjust([0.04, 0.001, 0.03, 0.2, 0.01]); // [0.09, 0.005, 0.09, 0.2, 0.04]
```

Holm's step-down correction multiplies the k-th smallest of n p-values by n − k + 1, keeps a running maximum in that order, and caps each value at 1 (Holm 1979). A test is significant at a level when its adjusted p-value is at most that level. R names the same rule `p.adjust(p, method = "holm")`.

## Test many hypotheses with a graph

When the hypotheses of a family have an order, such as a secondary hypothesis that counts only after its primary one is rejected, write the rule as a graph (Bretz et al. 2009). Each hypothesis holds a hypothesis weight, a share of alpha. When it is rejected, its weight flows to the other hypotheses along its transition weights. `GraphicalBonferroni` gives the adjusted p-values of `graph_test_shortcut` of R's graphicalMCP 0.3.1, to the last bit (ADR 0004):

```ts
import { GraphicalBonferroni } from '@zukhruf/statistics';

const graph = new GraphicalBonferroni({
  weights: [0.5, 0.5, 0, 0],
  transitions: [
    [0, 0.5, 0.5, 0],
    [0.5, 0, 0, 0.5],
    [0, 1, 0, 0],
    [1, 0, 0, 0],
  ],
});
graph.adjust([0.018, 0.01, 0.105, 0.006]); // [0.023999999999999997, 0.02, 0.105, 0.023999999999999997]
graph.test([0.018, 0.01, 0.105, 0.006], { alpha: 0.025 }).rejected; // [true, true, false, true]
graph.test([0.018, 0.01, 0.105, 0.6], { alpha: 0.025 }).levels; // [0, 0, 0.0125, 0.0125]
```

The sweep takes the hypothesis with the smallest p / w, the first one on a tie, gives it the largest p / w met so far, capped at 1, and updates the graph (Algorithm 1). A hypothesis whose weight is 0 has p / w = Infinity, also when p is 0, so its adjusted p-value is 1 until it gets weight. `test` rejects a hypothesis at alpha as `graph_test_shortcut` does: when its adjusted p-value before the cap, rounded to 10 decimals as R's `round` rounds, is at most alpha. The sweep carries weight in doubles, so an adjusted p-value that is alpha in theory can come out a few ulps above it, such as 0.05000000000048254, and it is still rejected (ADR 0005). Read `rejected` rather than comparing the adjusted p-values with alpha yourself.

`levels` is alpha times the weight of each hypothesis in the graph after the rejected hypotheses leave it, or in the first graph when every hypothesis is rejected: the local levels of the compatible simultaneous confidence intervals of Strassburger and Bretz (2008), Statistics in Medicine 27:4914-4927, doi:10.1002/sim.3338, as `simConfint` of R's gMCP 0.8-17 takes them (ADR 0007). A hypothesis that is not rejected gets its interval at its level, such as `new PercentileInterval({ low: 0.025, high: 0.975, method }).atAlpha(level)` of its bootstrap distribution; a rejected one has left the graph, so its level is 0 unless all are rejected, and its interval is bounded only at the value of its null hypothesis. The recipe [Test many hypotheses with a graph](./docs/recipes/test-many-hypotheses-with-a-graph.md) walks through the example.

## Fit ordinary least squares

A screen runs a design of factors and reads how much each level moves the response. `LeastSquares` fits y on the columns of x as `OLS(y, x).fit(method="qr")` of statsmodels 0.15.0 does, within a relative 1e-9 (ADR 0009). x holds the intercept column itself, as statsmodels' `exog` does. Here a factor of three levels and a factor of two levels are in sum coding: +1 for the level, −1 for the last level, 0 otherwise.

```ts
import { LeastSquares } from '@zukhruf/statistics';

const x = [
  [1, 1, 0, 1],
  [1, 1, 0, -1],
  [1, 0, 1, 1],
  [1, 0, 1, -1],
  [1, -1, -1, 1],
  [1, -1, -1, -1],
  [1, 1, 0, 1],
  [1, 0, 1, -1],
];
const fit = new LeastSquares(
  x,
  [0.62, 0.58, 0.71, 0.66, 0.49, 0.47, 0.64, 0.69],
);
fit.coefficients; // [0.5933333333333332, 0.013939393939393918, 0.0993939393939394, 0.01818181818181817]
fit.standardErrors; // [0.005427824560657741, 0.007626095389162367, 0.007626095389162367, 0.0055670221426890355]
fit.residualDf; // 4: 8 rows − 4 columns
fit.intervals(0.95)[1]; // { low: -0.0072340412756174005, high: 0.03511282915440524 }, as conf_int(alpha=0.05)

// The last level of the first factor: −(β₁ + β₂), with the standard error
// from the covariance, and its t interval with the residual df of the fit.
const c = fit.covariance;
const standardError = Math.sqrt(c[1][1] + c[2][2] + 2 * c[1][2]); // 0.008206099398622175
fit.interval(-(fit.coefficients[1] + fit.coefficients[2]), standardError, 0.95); // { low: -0.1361171178414044, high: -0.09054954882526221 }
```

The coefficients solve Rβ = Qᵀy, where QR is the Householder QR of ml-matrix 6.15.1. The scale s² is the sum of the squared residuals over the residual df n − p, and the covariance is s²·R⁻¹R⁻ᵀ. The interval is the estimate ± t · standard error, with the t quantile of `@stdlib/stats-base-dists-t-quantile` at 1 − (1 − level) / 2.

A fit always has standard errors. x whose columns are not linearly independent throws `RankDeficientError`, with the rank and the dependent columns: column j is dependent when |Rⱼⱼ| is at most max |Rᵢᵢ| · max(n, p) · ε, the tolerance of `numpy.linalg.matrix_rank`. Fewer rows than columns throw `RangeError` before the QR, and as many rows as columns leave no residual df, so `LeastSquares` throws `RangeError` there too; statsmodels gives the coefficients there, with NaN standard errors.

## Measure the agreement of two raters

A person and an LLM judge grade the same items from 0 to 3, as TREC and UMBRELA grade relevance. Before the judge replaces the person, you want to know how much the two agree beyond chance. Each statistic gives the value of its Python reference, to the last bit, except the asymptotic p-value of tau-b, which is within 4 ULP of SciPy's (ADR 0008):

```ts
import {
  CohenKappa,
  KrippendorffAlpha,
  OrdinalMetric,
  QuadraticWeights,
  Unweighted,
  kendallTauB,
} from '@zukhruf/statistics';

const grades = [0, 1, 2, 3];
const person = [3, 2, 0, 1, 3, 0, 2, 1, 0, 3, 2, 1];
const judge = [3, 3, 0, 1, 2, 0, 2, 2, 1, 3, 2, 0];

new CohenKappa({ labels: grades, weights: new QuadraticWeights() }).of(
  person,
  judge,
); // 0.8333333333333334, as cohen_kappa_score(..., labels=grades, weights="quadratic")
new KrippendorffAlpha({ domain: grades, metric: new OrdinalMetric() }).of([
  person,
  judge,
]); // 0.8389430516867843, as krippendorff.alpha(..., level_of_measurement="ordinal")
kendallTauB(person, judge); // { statistic: 0.7476962054560591, p: 0.0031432901263645247 }, as scipy.stats.kendalltau
```

- **Cohen's kappa** compares two raters, item by item. The weights say how much each disagreement counts: `Unweighted` for labels with no order, such as relevant and not relevant, and `LinearWeights` or `QuadraticWeights` for grades, where 3 against 2 counts less than 3 against 0. The weights read the index of a label in `labels`, so give the labels in their order, also the ones that no rater gives: a label that no rater gives changes the linear and the quadratic weights, as scikit-learn's `labels` changes them.
- **Krippendorff's alpha** compares two or more raters, and a rater can leave a unit out. `OrdinalMetric` is for grades, `NominalMetric` for labels with no order, and `IntervalMetric` for numbers whose differences mean something.
- **Kendall's tau-b** compares two orders: of grades and scores, or of the scores of systems under two judges. A pair tied in x or in y is neither concordant nor discordant, and tau-b divides by the pairs that are not tied, as SciPy does.

A statistic with no value is `undefined`, never NaN. scikit-learn, krippendorff and SciPy give NaN or raise there:

- kappa is `undefined` only when both raters give one and the same label to every item;
- alpha is `undefined` when no unit has two values, or when every pairable value is the same;
- tau-b is `undefined` when x or y has one value only, or when there are fewer than two pairs.

A rater who gives one label against a rater who gives several labels is not such a case for kappa and alpha. The SciFact judge-check of capricious had 277 pairs in its check `e5708928` of 2026-12-12. The human grade is always 1, and the judge gave 0 three times, 1 ninety times, 2 fifty times and 3 a hundred and thirty-four times:

```ts
// The count of each judge grade, 0 to 3.
const judged = [3, 90, 50, 134].flatMap((count, grade) =>
  Array.from({ length: count }, () => grade),
);
const human = judged.map(() => 1);

new CohenKappa({ labels: grades, weights: new Unweighted() }).of(human, judged); // 0
new CohenKappa({ labels: grades, weights: new QuadraticWeights() }).of(
  human,
  judged,
); // 0
new KrippendorffAlpha({ domain: grades, metric: new OrdinalMetric() }).of([
  human,
  judged,
]); // -0.45852138756103833
kendallTauB(human, judged); // undefined
```

Kappa is exactly 0, as `cohen_kappa_score` gives it: the observed disagreement equals the disagreement of chance. Alpha has a value, and tau-b has none, as SciPy gives NaN. A host that must name the case of a rater with one label detects it itself. The recipe [Check an LLM judge against the grades of a person](./docs/recipes/check-an-llm-judge-against-the-grades-of-a-person.md) gives the Python program and its output beside the TypeScript program.

## Errors

Each error is a `RangeError`. Its message says which input is out of range. `RankDeficientError` is a `RangeError` that also carries the `rank` and the `dependentColumns` of x.

| Error                | When                                                                                                                                                                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RangeError`         | `QuantileMethod.of` gets a `q` that is not from 0 to 1, or NaN: `A quantile is from 0 to 1, not 1.5` (`src/quantile/quantile-method.ts`).                                                                                                                |
| `RangeError`         | `QuantileMethod.of` gets no values: `A quantile needs at least one value`. `PercentileInterval.of` of an empty distribution throws it too.                                                                                                               |
| `RangeError`         | `IidBootstrap.distribution` or `IidBootstrap.interval` gets data with no items: `A bootstrap needs at least one item` (`src/bootstrap/iid-bootstrap.ts`).                                                                                                |
| `RangeError`         | `randomIndex(n)` gives an index out of 0 to n − 1: `A random index is from 0 to 9, not 10`.                                                                                                                                                              |
| `RangeError`         | `new GraphicalBonferroni` gets no weights: `A graph needs at least one hypothesis` (`src/multiple-testing/graphical-bonferroni.ts`).                                                                                                                     |
| `RangeError`         | `transitions` has another number of rows than `weights` has values: `A graph of 4 weights needs 4 rows of transitions, not 3`.                                                                                                                           |
| `RangeError`         | A row of `transitions` has another length: `Row 2 of the transitions has 3 values, not 4`.                                                                                                                                                               |
| `RangeError`         | A weight below 0, above 1, or NaN: `A weight is from 0 to 1, not 1.5 (hypothesis 1)`.                                                                                                                                                                    |
| `RangeError`         | The weights sum to more than 1: `The weights of a graph sum to at most 1, not 1.25`.                                                                                                                                                                     |
| `RangeError`         | A transition below 0, above 1, or NaN: `A transition is from 0 to 1, not -0.5 (from hypothesis 2 to hypothesis 3)`.                                                                                                                                      |
| `RangeError`         | A diagonal entry that is not 0: `A hypothesis passes no weight to itself, not 0.5 (hypothesis 2)`.                                                                                                                                                       |
| `RangeError`         | A row of `transitions` sums to more than 1: `The transitions from hypothesis 3 sum to at most 1, not 1.25`.                                                                                                                                              |
| `RangeError`         | `GraphicalBonferroni.adjust` gets another number of p-values: `A graph of 4 hypotheses adjusts 4 p-values, not 3`.                                                                                                                                       |
| `RangeError`         | `GraphicalBonferroni.adjust` gets a p-value below 0, above 1, or NaN: `A p-value is from 0 to 1, not 1.2 (hypothesis 2)`.                                                                                                                                |
| `RangeError`         | `GraphicalBonferroni.test` gets an alpha below 0, above 1, or NaN: `Alpha is from 0 to 1, not 1.5`. It checks the p-values first, as `adjust` does.                                                                                                      |
| `RangeError`         | `PercentileInterval.atAlpha` gets an alpha below 0, above 1, or NaN: `Alpha is from 0 to 1, not 1.5`.                                                                                                                                                    |
| `RangeError`         | `new BcaInterval` or `BcaConfidenceInterval.atAlpha` gets an alpha not above 0 and at most 1, or NaN: `A BCa interval's alpha is above 0 and at most 1, not 0`. `BcaInterval.of` of an empty distribution: `A BCa interval needs at least one resample`. |
| `RangeError`         | `new PairedPermutation` gets an `nResamples` that is not a positive whole number or Infinity: `nResamples is a positive whole number or Infinity, not 0` (`src/permutation/paired-permutation.ts`).                                                      |
| `RangeError`         | `PairedPermutation.test` gets x and y of different lengths: `x and y are paired, so they have the same length, not 3 and 2`.                                                                                                                             |
| `RangeError`         | `PairedPermutation.test` gets fewer than two pairs, as SciPy needs two or more observations: `A paired permutation test needs at least two pairs, not 1`.                                                                                                |
| `RangeError`         | `randomIndex(2)` gives a value other than 0 or 1: `A random index is from 0 to 1, not 2`.                                                                                                                                                                |
| `RangeError`         | `new CohenKappa` gets fewer than two labels: `Cohen's kappa needs at least two labels, not 1` (`src/agreement/cohen-kappa.ts`).                                                                                                                          |
| `RangeError`         | `new CohenKappa` gets a label twice: `Each label comes once, so 3 labels are not 2 labels`.                                                                                                                                                              |
| `RangeError`         | `CohenKappa.of` gets two raters with different numbers of labels: `The two raters label the same items, so they give as many labels, not 3 and 2`.                                                                                                       |
| `RangeError`         | `CohenKappa.of` gets no pairs: `Cohen's kappa needs at least one pair of labels`.                                                                                                                                                                        |
| `RangeError`         | `CohenKappa.of` gets a label that is not one of the labels: `The second rater gives 7 to item 2, which is not one of the labels`. scikit-learn leaves the pair out.                                                                                      |
| `RangeError`         | `new KrippendorffAlpha` gets fewer than two values in the domain: `Krippendorff's alpha needs at least two values in the domain, not 1` (`src/agreement/krippendorff-alpha.ts`).                                                                         |
| `RangeError`         | `new KrippendorffAlpha` gets a value twice: `Each value of the domain comes once, so 3 values are not 2 values`.                                                                                                                                         |
| `RangeError`         | `KrippendorffAlpha.of` gets rows of different lengths: `Each rater values the same units, so rater 1 has 2 values, not 3`.                                                                                                                               |
| `RangeError`         | `KrippendorffAlpha.of` gets a value that is not in the domain, NaN included: `Rater 1 gives NaN to unit 1, which is not a value of the domain`.                                                                                                          |
| `RangeError`         | `kendallTauB` gets x and y of different lengths: `x and y are paired, so they have the same length, not 3 and 2` (`src/correlation/kendall-tau-b.ts`).                                                                                                   |
| `RangeError`         | `kendallTauB` gets NaN: `x has NaN at index 1, not a value`. SciPy gives NaN.                                                                                                                                                                            |
| `RankDeficientError` | `new LeastSquares` gets x whose columns are not linearly independent (at least as many rows as columns): `x has rank 2, not 3: column 2 is a linear combination of the columns before it` (`src/least-squares/least-squares.ts`).                        |
| `RangeError`         | `new LeastSquares` gets fewer rows than columns (before the QR), or as many: `Least squares needs more rows than columns to estimate its standard errors, not 2 rows and 2 columns`.                                                                     |
| `RangeError`         | `new LeastSquares` gets x and y of different lengths, x with no column, rows of different lengths, or a value that is NaN or infinite: `x has NaN at row 1, column 1, not a finite value`.                                                               |
| `RangeError`         | `LeastSquares.interval` gets a level below 0, above 1, or NaN: `Level is from 0 to 1, not 1.5`.                                                                                                                                                          |

The bounds of a graph allow the tolerance of R's `all.equal`, 2^-26, as `graph_create` of graphicalMCP does. Hypotheses are numbered from 1 in the messages, as graphicalMCP names them H1, H2 and so on.

## API

```ts
// numpy.sum, numpy.mean, numpy.nanmean and numpy.std of a 1-D float64 array.
function sum(values: ArrayLike<number>): number;
// numpy.add.reduceat for increasing starts; throws RangeError for a start outside the values.
function addReduceat(
  values: ArrayLike<number>,
  starts: readonly number[],
): number[];
function mean(values: ArrayLike<number>): number;
function nanmean(values: ArrayLike<number>): number;
function std(
  values: ArrayLike<number>,
  options?: { readonly ddof?: number },
): number;

// A method of numpy.quantile. A subclass gives only where its rule reads the values.
abstract class QuantileMethod {
  abstract readonly name: QuantileMethodName;
  of(sorted: readonly number[], q: number): number;
  protected abstract valueAt(sorted: readonly number[], q: number): number;
  protected static value(sorted: readonly number[], index: number): number;
}
class Lower extends QuantileMethod {}
class Higher extends QuantileMethod {}
class Linear extends QuantileMethod {}
class InvertedCdf extends QuantileMethod {}

class ConfidenceInterval {
  constructor(low: number, high: number);
  readonly low: number;
  readonly high: number;
  isAbove(value: number): boolean;
  isBelow(value: number): boolean;
}

class DifferenceInterval extends ConfidenceInterval {
  constructor(low: number, high: number, observed: number);
  readonly observed: number;
}

// The method of scipy.stats.bootstrap. Exported as a type only.
interface ConfidenceIntervalMethod {
  readonly level: number;
  of(distribution: readonly number[]): ConfidenceInterval;
}

class PercentileInterval implements ConfidenceIntervalMethod {
  constructor(options: {
    readonly low: number;
    readonly high: number;
    readonly method: QuantileMethod;
  });
  get level(): number;
  // The same quantile method at alpha / 2 and 1 − alpha / 2. Throws RangeError
  // for an alpha out of 0 to 1.
  atAlpha(alpha: number): PercentileInterval;
  of(distribution: readonly number[]): ConfidenceInterval;
}

// The statistic's bootstrap distribution, its value on the data and its
// jackknife, as scipy's _bca_interval reads them. Exported as a type only.
type BcaEstimate = {
  readonly distribution: readonly number[];
  readonly observed: number;
  readonly jackknife: readonly number[];
};

// method='BCa' of scipy.stats.bootstrap (ADR 0010). Throws RangeError for an
// alpha not above 0 and at most 1.
class BcaInterval {
  constructor(options: {
    readonly alpha: number;
    readonly method: QuantileMethod;
  });
  get level(): number;
  // undefined where the observed statistic lies beyond every resample and the
  // distribution has a spread: z0 is infinite. Throws RangeError for a
  // distribution with no resample.
  of(estimate: BcaEstimate): BcaConfidenceInterval | undefined;
}

class BcaConfidenceInterval extends ConfidenceInterval {
  // The same estimate, bias, acceleration and quantile method at another
  // alpha. Throws RangeError for an alpha not above 0 and at most 1.
  atAlpha(alpha: number): ConfidenceInterval;
}

// The method of statsmodels' multipletests and R's p.adjust. Exported as a type only.
interface MultipleTestCorrection {
  adjust(pValues: readonly number[]): number[];
}

class Holm implements MultipleTestCorrection {
  adjust(pValues: readonly number[]): number[];
}

// graph_test_shortcut of R's graphicalMCP 0.3.1. Throws RangeError for a graph out of bounds.
class GraphicalBonferroni implements MultipleTestCorrection {
  constructor(graph: {
    readonly weights: readonly number[];
    readonly transitions: readonly (readonly number[])[];
  });
  adjust(pValues: readonly number[]): number[];
  // graphicalMCP's rejected: round(adjusted p before the cap at 1, 10) <= alpha.
  // levels: alpha times each weight of the graph after the rejected hypotheses
  // leave it, or of the first graph when all are rejected (gMCP's simConfint).
  // Throws RangeError for an alpha out of 0 to 1.
  test(
    pValues: readonly number[],
    options: { readonly alpha: number },
  ): { adjusted: number[]; rejected: boolean[]; levels: number[] };
}

class IidBootstrap {
  constructor(options: {
    readonly nResamples: number;
    readonly randomIndex: (n: number) => number;
  });
  distribution<T>(
    data: readonly T[],
    statistic: (resample: readonly T[]) => number | undefined,
  ): number[];
  interval<T>(
    data: readonly T[],
    statistic: (resample: readonly T[]) => number,
    method: ConfidenceIntervalMethod,
  ): BootstrapInterval;
  interval<T>(
    data: readonly T[],
    statistic: (resample: readonly T[]) => number | undefined,
    method: ConfidenceIntervalMethod,
  ): BootstrapInterval | undefined;
}

// scipy.stats.permutation_test with permutation_type='samples' and
// alternative='two-sided'. Throws RangeError for nResamples that is not a
// positive whole number or Infinity.
class PairedPermutation {
  constructor(options: {
    readonly nResamples: number;
    readonly randomIndex: (n: number) => number;
  });
  test<T>(
    x: readonly T[],
    y: readonly T[],
    statistic: (x: readonly T[], y: readonly T[]) => number,
  ): {
    readonly statistic: number;
    readonly p: number;
    // The smallest p the test could give for these pairs: exact, the p of
    // the most extreme null value; drawn, 2 / (kept + 1), capped at 1.
    readonly smallestP: number;
    readonly nullDistribution: readonly number[];
  };
  test<T>(
    x: readonly T[],
    y: readonly T[],
    statistic: (x: readonly T[], y: readonly T[]) => number | undefined,
  ):
    | {
        readonly statistic: number;
        readonly p: number;
        readonly nullDistribution: readonly number[];
      }
    | undefined;
}

// cohen_kappa_score of scikit-learn 1.10.0. undefined when both raters give
// one and the same label. Throws RangeError for labels or data out of range.
class CohenKappa<T> {
  constructor(options: {
    readonly labels: readonly T[];
    readonly weights: KappaWeights;
  });
  of(first: readonly T[], second: readonly T[]): number | undefined;
}

// The weights of cohen_kappa_score, at the index of two labels. Exported as a
// type only.
interface KappaWeights {
  weight(row: number, column: number): number;
}
class Unweighted implements KappaWeights {}
class LinearWeights implements KappaWeights {}
class QuadraticWeights implements KappaWeights {}

// krippendorff.alpha of the krippendorff package 0.9.0. A row is a rater and
// a column is a unit. undefined when no unit has two values or every
// pairable value is the same. Throws RangeError for a domain or data out of
// range.
class KrippendorffAlpha<T> {
  constructor(options: {
    readonly domain: readonly T[];
    readonly metric: DistanceMetric<T>;
  });
  of(data: readonly (readonly (T | undefined)[])[]): number | undefined;
}

// The level of measurement of krippendorff.alpha. Exported as a type only.
interface DistanceMetric<T> {
  distances(domain: readonly T[], counts: readonly number[]): number[][];
}
class NominalMetric implements DistanceMetric<unknown> {}
class OrdinalMetric implements DistanceMetric<unknown> {}
class IntervalMetric implements DistanceMetric<number> {}

// scipy.stats.kendalltau(x, y) of SciPy 1.18.0 with its defaults: the
// statistic and the exact p to the last bit, the asymptotic p within 4 ULP.
// undefined when x or y has one value only, or with fewer than two pairs.
// Throws RangeError for x and y of different lengths or NaN.
function kendallTauB(
  x: readonly number[],
  y: readonly number[],
): { readonly statistic: number; readonly p: number } | undefined;

class BootstrapInterval extends ConfidenceInterval {
  readonly resamples: number;
  readonly nResamples: number;
}

// OLS(y, x).fit(method="qr") of statsmodels 0.15.0, within a relative 1e-9.
// Throws RankDeficientError for x of rank below its columns, and RangeError
// for no more rows than columns or input out of range.
class LeastSquares {
  constructor(x: readonly (readonly number[])[], y: readonly number[]);
  readonly coefficients: readonly number[];
  readonly standardErrors: readonly number[];
  readonly covariance: readonly (readonly number[])[];
  readonly residualDf: number;
  readonly scale: number;
  // conf_int(alpha=1 − level) of statsmodels.
  intervals(level: number): ConfidenceInterval[];
  // estimate ± t · standardError, t of the residual df at 1 − (1 − level) / 2.
  interval(
    estimate: number,
    standardError: number,
    level: number,
  ): ConfidenceInterval;
}

class RankDeficientError extends RangeError {
  readonly rank: number;
  // Each is a linear combination of the columns before it, numbered from 0.
  readonly dependentColumns: readonly number[];
}
```

## Documentation

**Recipes**

- [Give the interval that a Python program gives](./docs/recipes/give-the-interval-that-a-python-program-gives.md)
- [Read an interval from resamples that you draw yourself](./docs/recipes/read-an-interval-from-resamples-you-draw.md)
- [Test many hypotheses with a graph](./docs/recipes/test-many-hypotheses-with-a-graph.md)
- [Check an LLM judge against the grades of a person](./docs/recipes/check-an-llm-judge-against-the-grades-of-a-person.md)

**Copied code**

- [Copied code](./docs/copied-code.md): the confusion matrix of `CohenKappa` is a copy of the one of `@zukhruf/evals`.

**Decisions**

- [ADR 0001: one home for the percentile bootstrap that six places copied, reached through a workspace path](docs/adr/0001-one-home-for-the-percentile-bootstrap-that-six-places-copied.md)
- [ADR 0002: one home for the pairwise sum of NumPy that four places copied](docs/adr/0002-one-home-for-the-pairwise-sum-of-numpy-that-four-places-copied.md)
- [ADR 0003: a multiple-test correction is a Strategy, and Holm moves here from mteb](docs/adr/0003-a-multiple-test-correction-is-a-strategy-and-holm-moves-here-from-mteb.md)
- [ADR 0004: graphical multiple testing lives here beside Holm, with the values of graphicalMCP](docs/adr/0004-graphical-multiple-testing-lives-here-beside-holm-with-the-values-of-graphicalmcp.md) (superseded in part by ADR 0005)
- [ADR 0005: GraphicalBonferroni also gives the rejections of graphicalMCP at alpha](docs/adr/0005-graphical-bonferroni-also-gives-the-rejections-of-graphicalmcp-at-alpha.md)
- [ADR 0006: the paired permutation test of SciPy lives here](docs/adr/0006-the-paired-permutation-test-of-scipy-lives-here.md)
- [ADR 0007: GraphicalBonferroni also gives the local levels of gMCP's simultaneous confidence intervals](docs/adr/0007-graphical-bonferroni-also-gives-the-local-levels-of-gmcps-simultaneous-confidence-intervals.md)
- [ADR 0008: agreement between raters and rankings follows scikit-learn, krippendorff and SciPy](docs/adr/0008-agreement-between-raters-and-rankings-follows-scikit-learn-krippendorff-and-scipy.md)
- [ADR 0009: ordinary least squares of statsmodels lives here, on the QR of ml-matrix with the rank tolerance of NumPy](docs/adr/0009-ordinary-least-squares-of-statsmodels-lives-here-on-the-qr-of-ml-matrix.md)
- [ADR 0010: the BCa interval of SciPy lives here and reads the distribution, the observed statistic and the jackknife](docs/adr/0010-the-bca-interval-of-scipy-lives-here-and-reads-the-distribution-the-observed-statistic-and-the-jackknife.md)
