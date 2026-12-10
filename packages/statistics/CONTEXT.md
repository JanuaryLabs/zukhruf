# Statistics

An eval gives a number for a dataset, such as a mean score. This context says how sure that number is: it draws the dataset again many times and reads the spread of the numbers it gets. It also says whether two paired samples differ beyond chance: it swaps the two values of each pair at random many times and reads how often the swapped data gives a statistic as far from 0 as the real one.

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
