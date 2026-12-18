# The BCa interval of SciPy lives here and reads the distribution, the observed statistic and the jackknife

Status: Accepted 2026-12-18 (zukhruf #8364, capricious #8014 Tier 3 change 16).

Changed 2026-12-18 (#8364, review): "no spread" is read with numpy.allclose (rtol 1e-9, atol 1e-12), not `===`, and a jackknife with no spread or fewer than two values has a = 0 (the BC interval) instead of no interval; only an infinite z0 leaves `of` with no value (point 4).

Decision-makers: Ezz, on the method (2026-12-18: BCa is the default marginal interval of a paired comparison, with no option, as `scipy.stats.bootstrap`'s default `method='BCa'` and MLflow's `compare_evaluations`); the zukhruf session of #8364, on the seam, the degenerate cases and the port of `ndtri`, from the evidence below.

## Context

`PercentileInterval` reads two quantiles of a bootstrap distribution, so `ConfidenceIntervalMethod#of` takes the distribution alone. The bias-corrected and accelerated interval (Efron 1987; Efron and Tibshirani 1993, 14.3 and 15.4, Eq. 15.36) reads more. SciPy 1.18.0's `_bca_interval` (`scipy/stats/_resampling.py`, lines 110-166) reads:

- `theta_hat_b`, the bootstrap distribution;
- `theta_hat`, the statistic of the data, for the bias `z0_hat = ndtri(percentile)`, where `_percentile_of_score` (lines 97-107) counts the resamples below it and those at most it and divides by 2B: a tie counts one half;
- `theta_hat_i`, the jackknife, the statistic with item i left out (`_jackknife_resample`, lines 55-72), for the acceleration `a_hat = 1/6 * Σ(U³)/n³ / (Σ(U²)/n²)^(3/2)` with `U_i = (n − 1)(mean − theta_hat_i)`. A paired bootstrap (`paired=True`) resamples the indices of the pairs, one sample, so its jackknife leaves out one pair at a time.

It gives the levels `alpha_1 = ndtr(z0 + (z0 + z)/(1 − a(z0 + z)))` and `alpha_2` with −z, z = `ndtri(alpha)`, and `bootstrap` reads `stats.quantile(theta_hat_b, [alpha_1, alpha_2])`, whose default method is `'linear'` (lines 650-662).

Where the levels have no value SciPy's interval is NaN, with a `DegenerateDataWarning` ("The BCa confidence interval cannot be calculated", lines 664-670). Two causes give NaN, read from the formula and checked on SciPy 1.18.0:

- the jackknife has no spread: every `U_i` is 0, so `a_hat` is 0 / 0. Two equal samples give it: `bootstrap((x, x), …, paired=True)` is `(nan, nan)` with the warning (`fixtures/bca`, case "two equal samples");
- the observed statistic lies beyond every resample: the share is 0 or 1, `z0_hat` is ±∞, and `±∞ / (1 − a·±∞)` is NaN for every a (0 · ∞ is NaN when a is 0).

## Decision

1. **`BcaInterval` reads a `BcaEstimate`: `{ distribution, observed, jackknife }`**, the three inputs of `_bca_interval`, and reads its two quantiles with a `QuantileMethod`, as `PercentileInterval` does, from a sorted copy. The caller computes the jackknife, since only it knows its statistic and its items; the class is not a `ConfidenceIntervalMethod`, whose `of` takes the distribution alone, and `IidBootstrap#interval` keeps that interface.
2. **The constructor takes `alpha`, alpha / 2 in each tail**, so 0.05 gives the tail 0.025 to the last bit (ADR 0007); `level` is 1 − alpha. alpha is above 0 and at most 1: at 0 the levels are the limits `ndtr(z0 − 1/a)`, not 0 and 1, so a "level 1" BCa interval is not the whole distribution.
3. **`of` gives a `BcaConfidenceInterval`, which cuts the same estimate again (`atAlpha`)**: z0 and a do not depend on alpha, so the interval of one hypothesis at its local level, such as a simultaneous interval of a graph (ADR 0007), reuses the sort, the bias and the acceleration. An estimate that has an interval at one alpha has one at every alpha, so a cut never lacks a value.
4. **The degenerate cases are typed, not NaN.** "No spread" is `numpy.allclose` of each value and the first, rtol 1e-9 and atol 1e-12, the rule by which `@zukhruf/evals`' `pairedEffectSize` reads a constant difference (MLflow's): a ratio of sums whose terms are equal in exact arithmetic comes out of floating-point sums with noise in its last bits, so `===` read a constant-rate win (baseline 0.5·w / w and change 0.7·w / w on each of 100 tests, wholes w from 1 to 19) as a distribution with spread and a jackknife with none, and gave it no interval (the review of #8364: 7 of 24 such comparisons). SciPy does not reliably give NaN there either: on comparable data its pairwise sums leave noise in the jackknife and it gives a finite interval.
   - A distribution with no spread gives `[c, c]` at every alpha, c its lowest value: every quantile of it is c, up to noise, whatever the levels. This is not a fallback to another method: it is the BCa interval, whose levels do not matter there. SciPy is NaN in this case when the jackknife has no spread too, such as two equal samples.
   - A jackknife with no spread, or with fewer than two values, has the acceleration a = 0, so the interval is the bias-corrected (BC) interval of Efron (1987), which BCa extends with a. The formula's a is 0 / 0 there: the jackknife shows no skew to correct for, and `a = 0` is the acceleration of a jackknife with no skew. It is not a fallback to the percentile interval: the bias z0 is still read. A caller whose jackknife leaves out items that have no statistic, such as a paired comparison where one test holds a side's only whole (evals ADR 0023), can be left with one value; it gets the BC interval, not no interval.
   - The observed statistic lies beyond every resample: z0 is ±∞, the levels have no value, and `of` gives `undefined`; the caller decides, as `IidBootstrap#interval` gives `undefined` when no resample has a value. A search of 17,310 small paired comparisons with spread (2 to 6 tests, wholes 0 to 3) found no such case: a resample equal to the observed statistic, or resamples on each side, keep the share inside (0, 1). It stays typed.
5. **`ndtri` is ported from Cephes**, as `ndtr` is (ADR 0008): `src/interval/ndtri.ts`, with Cephes' three rational functions. Each coefficient is the double in the bytes of SciPy 1.18.0's `scipy/special/_ufuncs.so` (a negative one as its absolute value where the compiler subtracts it). The central way reads no log and gives SciPy's bits; the tails read `Math.log`, which can give other last bits than the C library's: a fuzz of 150,000 y found at most 5 ULP. `polevl` and `p1evl` are a second copy of those of `ndtr.ts` (`docs/copied-code.md`).

## Evidence

`fixtures/bca/generate.py` runs `scipy.stats.bootstrap(method='BCa', paired=True)` of SciPy 1.18.0 on six cases (a symmetric and a skewed mean difference, 0/1 scores whose resamples tie with the observed statistic, a ratio of sums, 2 pairs, two equal samples) at 12 alphas in all, and holds the distribution, the observed statistic and the jackknife.

- With the linear quantile of `scipy.stats.quantile` (`(1 − g) y[j] + g y[j + 1]`) and SciPy's tail `(1 − confidence_level) / 2`, `BcaInterval` gives SciPy's ends to the last bit in every case.
- With numpy's linear method (`Linear`, NumPy's `_lerp`) and the tail alpha / 2, the ends are at most 1.07e-14 from SciPy's. The difference is the quantile formula and the tail's last bits, not the BCa levels.
- Two equal samples: SciPy gives NaN; `BcaInterval` gives [0, 0].
- A jackknife with no spread: `BcaInterval` gives the interval of a jackknife with no skew (a = 0), at the same z0 (`bca-interval.test.ts`).

## Considered Options

- **Widen `ConfidenceIntervalMethod#of` to take the estimate.** `IidBootstrap#interval` would compute a statistic of the data and n jackknife statistics for every method, and a percentile interval reads neither.
- **Fall back to the percentile interval when the levels have no value.** It would hand a reader a percentile interval under a BCa name; a caller that wants it can build one.
- **`===` for no spread, and no interval when the jackknife has none.** Noise in the last bits of a ratio of sums made a clear win untested; equality decided by the order of floating-point sums is no statement about the data.
- **NaN, as SciPy.** A NaN is not JSON and passes every comparison silently.
- **`atAlpha` on `BcaInterval`, as on `PercentileInterval`.** It would sort the distribution and compute the bias and the acceleration again for each cut, and its result could lack a value where the marginal one has one only by the type, not by the data.

## Consequences

- `@zukhruf/statistics` exports `BcaInterval`, `BcaConfidenceInterval` and `BcaEstimate`.
- `@zukhruf/evals` gives every paired comparison the BCa interval (evals ADR 0023).
