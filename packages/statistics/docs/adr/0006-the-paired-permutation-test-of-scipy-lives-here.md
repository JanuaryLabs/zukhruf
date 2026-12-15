# The paired permutation test of SciPy lives here

Status: Accepted 2026-12-10 (backlog #7219, step 1 of retrieval-eval #7757).

Changed 2026-12-15 (capricious #8188): the result also has `smallestP`, the smallest p the test could give for these pairs, so that a host can warn when it is above a hypothesis's local level and the test can never reject (evals ADR 0019). SciPy 1.18.0's `PermutationTestResult` has only `statistic`, `pvalue` and `null_distribution`, so `smallestP` follows the rule of `p`: with every swap pattern, every arrangement of the pairs has one null distribution, and `smallestP` is the smaller `p` of its highest and lowest value; when drawn, it is the `p` of an observed value beyond every drawn one, 2 / (kept + 1), capped at 1. The knowledge is the test's, so it lives here, not in each host (capricious had copied the rule). `generate.py` records SciPy's `pvalue` of the most extreme arrangement of each exact case as `smallestP`, and the golden test asserts it to the last bit.

Decision-makers: Ezz, on "follow the others" for the comparison test of retrieval-eval (2026-12-10).

`@zukhruf/evals` compares two runs with a paired bootstrap. Its p-value is 2 times the smaller share of the resampled differences on each side of 0. This p is liberal at small alpha. Urbano, Lima and Hanjalic (SIGIR 2019, arXiv 1905.11096) measured it on IR data with a known null: "For the typical IR case of n = 50 topics and α = 0.05 … the t-test and the permutation tests maintain a Type I error rate of just 0.05, while the bootstrap test is at 0.059 in the 2-tailed case", and at α = 0.01 "the bootstrap going up to 0.014". They propose to stop using the bootstrap test. Smucker, Allan and Carterette (CIKM 2007) "recommend the randomization test as the preferred test in all cases for which it is applicable", and name "the systematic bias towards smaller p-values" of the bootstrap as their largest concern. The probe of #7757 (10,000 null replications, 2,000 resamples, synthetic nDCG-like scores) agrees. At n = 300 the bootstrap p rejects 0.0538 of true nulls at 0.05, and the permutation p rejects 0.0512. At n = 50 the bootstrap p rejects 0.0575, and the permutation p rejects 0.0485. Our bootstrap p can also be exactly 0, which is not a valid p-value.

The leaders give this test. ranx's `compare` offers `"fisher"`, a randomization test that swaps the two scores of each query. SciPy gives `scipy.stats.permutation_test` with `permutation_type='samples'`. @zukhruf/statistics had no permutation test (`src/index.ts` before this change). The test is a fact of statistics, not of a host, so it lives here beside `IidBootstrap`.

## Decision

`PairedPermutation` is `scipy.stats.permutation_test(data, statistic, permutation_type='samples', alternative='two-sided', n_resamples)` of SciPy 1.18.0.

- `new PairedPermutation({ nResamples, randomIndex })` takes the generator shape of `IidBootstrap`. `nResamples` is a positive whole number or Infinity, as SciPy's `_permutation_test_iv` checks it.
- `test(x, y, statistic)` takes two samples paired by index, of the same length and with at least two pairs, as SciPy needs. Each resample swaps x[i] and y[i], or keeps them. It gives `{ statistic, p, nullDistribution }`.
- When 2^n is at most `nResamples`, the null distribution is every one of the 2^n swap patterns, in the order of SciPy's `itertools.product`, and the generator gives nothing. Else each of the `nResamples` resamples draws `randomIndex(2)` for each pair, in order, and 1 swaps the pair.
- `p` is SciPy's two-sided p (`scipy/stats/_resampling.py`, lines 2118-2150): 2 times the smaller one-sided share, capped at 1. A drawn test adds 1 to each count and to the divisor, so `p` is never 0. An exact test adds 0. A null value within 100 machine epsilons of the observed statistic, relative to it, counts as equal to it.
- A resample whose statistic is `undefined` is left out, as `IidBootstrap` leaves it out (#6267), and the count kept divides `p`. SciPy keeps a NaN there in its divisor. When the observed statistic is `undefined`, or no resample has a statistic, the result is `undefined`.
- The result has no `exact` flag and no count of resamples: `nullDistribution.length` is the count kept, and a caller that needs to know whether the test was exact compares 2^n with `nResamples`.

## Considered Options

- **Keep the paired bootstrap p in `@zukhruf/evals`.** It is liberal at small alpha, as the measurements above show, and it carries that excess into Holm and the graphical procedures, which need valid p-values.
- **A paired t-test here.** `@stdlib/stats-ttest` 0.2.3 gives the paired Student t-test, and it is maintained. The statistic of `@zukhruf/evals` is a ratio of sums, which a t-test cannot test: Smucker et al. say "The t-test is only applicable for measuring the significance of the difference between means". No caller needs a t-test now.
- **A statistic of `(pairs, swapped)`, as the research sketch proposed.** SciPy's statistic takes the two resampled samples. A caller then writes one function for the observed value and for each resample, and needs no knowledge of the swap patterns.
- _*ranx's p, the share of resamples with |Δ*| ≥ |Δ|, with no +1._* It can be 0, and it has no tolerance for float error. SciPy's p has both.

## Consequences

- `@zukhruf/evals` takes the p of a comparison of two runs from `PairedPermutation` next (retrieval-eval #7757). It keeps the percentile interval of `IidBootstrap` for the reported difference.
- An exact test gives SciPy's result to the last bit. A drawn test cannot match SciPy's draws, because SciPy draws whole permutations from a NumPy generator.
- The cost is one statistic per resample. At 300 pairs and 100,000 resamples the generator gives 3e7 indices, as many as a bootstrap of the same size.

## Confirmation

- `src/fixtures/permutation/generate.py` records `statistic`, `pvalue` and `null_distribution` of SciPy 1.18.0 (NumPy 2.5.5) for 8 exact cases: 2 pairs, 2^n equal to `n_resamples`, a p above 1 before the cap, the most extreme observed value, null values a few ulps from the observed one that the tolerance counts (the script checks that the tolerance changes p), a ratio of sums, 10 pairs, and a null distribution whose smallest p is at its lowest value. `src/permutation/paired-permutation.golden.test.ts` asserts each one to the last bit, with a generator that throws.
- `src/permutation/paired-permutation.test.ts`: the order of the draws, a drawn p that is never 0, two runs of one seed, resamples left out in a drawn test and in an exact test, no result, an observed NaN, and each error.
- Each test was proven with the write-test skill's `mutate.mjs`: 21 mutations of `src/permutation/paired-permutation.ts`, all CAUGHT.
- Sources: SciPy 1.18.0 `scipy/stats/_resampling.py` (`_calculate_null_samples`, `_calculate_null_pairings`, `_permutation_test_iv`, `permutation_test`). Urbano et al. 2019 (arXiv 1905.11096). Smucker et al. 2007. ranx 0.3.21 `statistical_tests/fisher_randomization_test.py`. The research of #7757: `~/.claude/scratch/research/retrieval-eval-comparison-test.md`.
