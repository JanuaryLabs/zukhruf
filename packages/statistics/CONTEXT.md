# Statistics

An eval gives a number for a dataset, such as a mean score. This context says how sure that number is: it draws the dataset again many times and reads the spread of the numbers it gets. It also says whether two paired samples differ beyond chance: it swaps the two values of each pair at random many times and reads how often the swapped data gives a statistic as far from 0 as the real one. And it says how much two or more raters agree beyond chance, such as an LLM judge and a person who grade the same items.

## Language

**Pairwise sum**:
The order in which `numpy.sum` adds float64 values: blocks of up to 128 values in 8 accumulators, and two halves for more values. Another order can give other last bits.
_Avoid_: sum (without the order), Kahan sum (another algorithm)

**NaN mean**:
The mean that `numpy.nanmean` gives: each NaN becomes 0, the pairwise sum adds all the values, and the sum is divided by the number of values that are not NaN. A mean of only the values that are not NaN adds in other blocks, so it can give other last bits.
_Avoid_: mean of the values that are not NaN (another order)

**Standard deviation**:
The value that `numpy.std` gives: the square root of the pairwise sum of the squared deviations from the mean, divided by n − `ddof`. `ddof` 0 gives the population standard deviation, and `ddof` 1 the sample standard deviation.
_Avoid_: SD, population SD (say `ddof` 0)

**Resample**:
One new version of the data that a resampling method makes. In a bootstrap, it is a sample with as many items as the data, drawn with replacement: an item can come twice, and another item can be absent. In a paired permutation test, it is the data with the two values of some pairs swapped. `nResamples` counts them in both.

**IID bootstrap**:
The bootstrap of independent items: each resample draws its items from all the items of the data, with replacement. The name comes from [`arch.bootstrap.IIDBootstrap`](https://arch.readthedocs.io/en/latest/bootstrap/generated/arch.bootstrap.IIDBootstrap.html), and `IidBootstrap` is this bootstrap. A stratified bootstrap draws in each stratum; its callers draw their own resamples.

**Statistic**:
The number that a caller computes from the items of one resample, such as their mean.

**Bootstrap distribution**:
The statistic of each resample that has one. A resample whose statistic has no value, such as a ratio of sums with no whole, is left out, as R boot's `boot.ci` keeps only the finite statistics, and the interval says how many resamples it kept.

**Random index**:
An index from 0 to n − 1 that the caller's random generator gives. In a bootstrap, one random index picks one item of a resample. In a paired permutation test, one random index from 0 to 1 says whether one pair swaps (1) or not (0).

**Paired permutation test**:
The test of scipy's `permutation_test` with `permutation_type='samples'`: each resample swaps the two values of each pair, or keeps them, and the statistic of each resample makes the null distribution. When the 2^n swap patterns are at most `nResamples`, it takes every pattern and draws nothing (an exact test). `PairedPermutation` is this test (ADR 0006).
_Avoid_: randomization test (another name for the same test; say paired permutation test), sign-flip test (the same test when the statistic is a mean difference)

**Null distribution**:
The statistic of each resample of a permutation test that has one: the values the statistic takes when the two values of a pair can be swapped, that is, when the two samples do not differ. scipy calls it `null_distribution`.

**Two-sided p-value**:
Two times the smaller of the two one-sided p-values, at most 1, as scipy gives it. A one-sided p-value is the share of the null distribution at or below (or at or above) the observed statistic; a drawn test counts the observed statistic as one more resample, so p is never 0.

**Smallest attainable p-value**:
The smallest two-sided p-value a permutation test could give for its data, whatever the arrangement of each pair. An exact test gives it to the most extreme value of its null distribution, which every arrangement shares: 2 / 2^n when no value ties the extreme. A drawn test gives it to an observed value beyond every drawn one: 2 / (resamples + 1). A test whose smallest p is above a level can never reject at that level. `PairedPermutation`'s `smallestP` (ADR 0006).
_Avoid_: minimum p (say smallest attainable p-value), p floor

**Quantile**:
A number `q` from 0 to 1 that says where to read sorted values: 0 is the lowest value, 1 is the highest value. `numpy.quantile` requires `q` from 0 to 1.

**Quantile method**:
The rule that gives the value at a quantile `q` of sorted values when `(n − 1)q` is not a whole number. NumPy names these rules, such as `linear` and `inverted_cdf`.
_Avoid_: percentile function (a percentile is a quantile times 100)

**Confidence interval**:
A low and a high value, such as the 2.5% and the 97.5% quantile of a bootstrap distribution.
_Avoid_: CI

**Confidence interval method**:
The rule that gives a confidence interval from a bootstrap distribution, such as the percentile interval. SciPy calls it the `method` of `scipy.stats.bootstrap`. It states its confidence level: the share of the distribution that its interval covers, such as 0.95 (SciPy's `confidence_level`).

**Percentile interval**:
The confidence interval that two quantiles of the bootstrap distribution give, both read with one quantile method. Its level is the high quantile minus the low one.

**BCa interval**:
The bias-corrected and accelerated confidence interval (Efron 1987), the default method of `scipy.stats.bootstrap`: two quantiles of the bootstrap distribution at levels moved by the bias, read from the share of the distribution below the observed statistic, and by the acceleration, read from the jackknife. It reads a **BCa estimate**: the distribution, the observed statistic and the jackknife. A distribution with no spread (numpy.allclose) gives its one value at both ends; a jackknife with no spread has no acceleration, which gives the bias-corrected interval; only an observed statistic beyond every resample leaves it with no interval (ADR 0010).
_Avoid_: bias-corrected interval (the BC interval has no acceleration)

**Jackknife**:
The statistic of the data with one item left out, for each item in order. A paired bootstrap leaves out one pair at a time.

**Difference interval**:
The confidence interval of (change − baseline). It lies above 0 when the change is better on every likely resample, and below 0 when it is worse. `DifferenceInterval` also holds the observed difference: the difference that the data gives. The verdict that a caller reads from it stays with the caller.

**Adjusted p-value**:
The p-value of one test of a family after a multiple-test correction: the smallest level at which the correction rejects the test. A test is rejected at a level when its adjusted p-value is at most that level (Bretz et al. 2011); `GraphicalBonferroni.test` reads it rounded to 10 decimals, as graphicalMCP does, so float error a few ulps above the level still rejects (ADR 0005). `Holm` and `GraphicalBonferroni` give one for each p-value, in the order of the p-values.
_Avoid_: corrected p-value, q-value (the term of a false discovery rate)

**Graph**:
A rule for a family of hypotheses with an order, after Bretz, Maurer, Brannath and Posch (2009): a hypothesis weight for each hypothesis and a transition weight for each pair. When a hypothesis is rejected, its weight flows along its transition weights, and the graph is updated (their Algorithm 1). graphicalMCP calls it an `initial_graph`.
_Avoid_: gatekeeping tree (one kind of graph)

**Hypothesis weight**:
The share of alpha that a hypothesis of a graph holds, from 0 to 1. The weights of a graph sum to at most 1. A hypothesis whose weight is 0 cannot be rejected until it gets weight. The term is graphicalMCP's (`hypotheses` of `graph_create`).
_Avoid_: local alpha (the weight times alpha)

**Transition weight**:
The share of the weight of one hypothesis of a graph that goes to another hypothesis when the first one is rejected, from 0 to 1. The transition weights out of a hypothesis sum to at most 1, and a hypothesis passes no weight to itself. The term is graphicalMCP's (`transitions` of `graph_create`).
_Avoid_: edge weight (also used for the weight of a hypothesis), transition probability

**Local level**:
The level at which one hypothesis of a graph gets its confidence interval: alpha times the weight of the hypothesis in the graph after the rejected hypotheses leave it, or in the first graph when every hypothesis is rejected. `GraphicalBonferroni.test` gives it as `levels`. gMCP's `simConfint` calls it alpha_j (Strassburger and Bretz 2008, ADR 0007). A rejected hypothesis has left the graph, so its local level is 0 unless all are rejected.
_Avoid_: adjusted alpha, local alpha (say local level)

**Rater**:
A person or a program that gives a value to each item, such as a relevance grade from 0 to 3. An LLM judge is a rater.
_Avoid_: annotator, coder, assessor (the same role; say rater)

**Label**:
One of the values a rater can give for Cohen's kappa, such as the grade 2 or "relevant". The labels are given in their order, because the weights read the index of each label. scikit-learn calls them `labels`.
_Avoid_: class (a type of TypeScript)

**Value domain**:
The values a rater can give for Krippendorff's alpha, in their order, as `value_domain` of krippendorff. The ordinal metric reads the order. `KrippendorffAlpha` calls it `domain`.

**Cohen's kappa**:
The agreement of two raters beyond chance: 1 minus the weighted disagreement they show divided by the weighted disagreement that chance gives, where chance pairs the labels of one rater with the labels of the other at random. 1 is perfect agreement, 0 is the agreement of chance, and a value below 0 is less agreement than chance. `CohenKappa` gives the kappa of scikit-learn's `cohen_kappa_score` (ADR 0008).
_Avoid_: kappa score (scikit-learn's name of the function, not of the value)

**Kappa weights**:
The weight of each disagreement of Cohen's kappa, from the index of the two labels: 1 for each disagreement (unweighted), the distance of the two indices (linear), or its square (quadratic, Cohen 1968). Two equal labels weigh 0.

**Krippendorff's alpha**:
The agreement of two or more raters beyond chance, where a rater can leave a unit out: 1 minus the disagreement of the values within each unit divided by the disagreement of all pairable values. Each disagreement is a distance of the level of measurement. `KrippendorffAlpha` gives the alpha of krippendorff's `alpha` (ADR 0008).

**Unit**:
One item that the raters of Krippendorff's alpha give values to: one column of the reliability data, where each row is one rater.

**Pairable value**:
A value of a unit that has at least two values. A unit with one value tells nothing about agreement, so its value is not pairable.

**Coincidence**:
One pair of values from two different raters of the same unit. Each unit adds each of its pairs, divided by the number of its pairable values less 1, so each unit counts as much as its pairable values.

**Level of measurement**:
What a distance between two values means for Krippendorff's alpha: nominal (two different values are at distance 1), ordinal (the count of the values between them, from their ranks), or interval (the square of their difference). krippendorff calls it `level_of_measurement`, and `DistanceMetric` is its type.
_Avoid_: scale, metric (without the level)

**No value**:
The result of an agreement statistic that is 0 divided by 0. Kappa has no value only when both raters give one and the same label to every item. Alpha has none when no unit has two values or every pairable value is the same. Tau-b has none when x or y has one value only, or with fewer than two pairs. A rater who gives one label against a rater who gives several gives a kappa of exactly 0 and an alpha with a value, not no value. scikit-learn, krippendorff and SciPy give NaN or raise. This package gives `undefined`.
_Avoid_: NaN, zero agreement (another value)

**Kendall's tau-b**:
The rank correlation of two lists paired by index, with ties: (concordant pairs - discordant pairs) divided by the square root of (pairs not tied in x) times (pairs not tied in y) (Kendall 1945). `kendallTauB` gives the statistic and the two-sided p-value of SciPy's `kendalltau`: the statistic and the exact p-value to the last bit, and the asymptotic p-value within 4 ULP, because it reads V8's `Math.exp` where SciPy reads the C library's `exp` (ADR 0008).
_Avoid_: Kendall correlation (also tau-a and tau-c)

**Concordant pair**:
Two items whose two values are in the same order in x and in y. A discordant pair has them in the opposite order. A pair tied in x or in y is neither.

**Exact p-value**:
The p-value of tau-b from the count of permutations of n values with each number of discordant pairs (Kendall 1970). SciPy takes it when no value is tied and n is at most 33, or when at most one pair is out of order (or in order). Else it takes the asymptotic p-value: the normal distribution with Kendall's variance with ties.

**ULP**:
A unit in the last place: the distance from one float to the next. Two values 4 ULP apart differ in their last bits only, by a relative error below 1e-15. The asymptotic p-value of tau-b is within 4 ULP of SciPy's.
_Avoid_: epsilon (the ULP of 1 only)

**Ordinary least squares**:
The coefficients β that make the sum of the squared residuals y − xβ smallest. `LeastSquares` gives the fit of statsmodels 0.15.0 `OLS(y, x).fit(method="qr")` within a relative 1e-9: the coefficients, their standard errors and covariance, the residual degrees of freedom and the scale s² (ADR 0009).
_Avoid_: regression (also logistic and other models), OLS (in prose)

**Residual degrees of freedom**:
n − p: the rows of x less its columns. The scale s² divides the sum of the squared residuals by it, and the t quantile of an interval reads it. At 0 or below (fewer rows than columns), a fit has no standard errors, so `LeastSquares` refuses it with `RangeError`.

**Rank-deficient**:
x whose columns are not linearly independent: a column is a linear combination of the columns before it, within NumPy's tolerance on the diagonal of R. Least squares then has no one solution, so `LeastSquares` throws `RankDeficientError`; fewer rows than columns are refused before that, with `RangeError`.
_Avoid_: singular (a square matrix), collinear (also near, not exact, dependence)
