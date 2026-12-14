# A verdict's p comes from the paired permutation test

Status: Accepted 2026-12-10 (backlog #7757, step 2).

Superseded in part on 2026-12-14 (#8224) for the draw order. Ezz decided on 2026-12-14 that each verdict draws from its own stream, seeded by the comparison's seed and the verdict's own names, so a verdict depends only on its own data and the seed. One generator in a fixed order made each verdict's draws depend on the verdicts drawn before it: in Meddit (#8178), declaring three secondary measures moved a primary nDCG@10's adjusted p from 0.053 to 0.044, inconclusive to better, on byte-identical scores. `PairedComparison` takes `stream: (compared) => randomIndex` where it took `randomIndex`, and `verdict` takes two `IdentifiedExperiment`s: each verdict asks the stream once for the ids of its two experiments and its name (`Compared`), and draws the bootstrap, then the permutation test, from that stream alone. The caller still gives the generator (ADR 0004, point 9), so a host that matches Python's `random` keeps it. `compareRuns(declared, …)` of `./ranking` reads the resamples and the seed from `declared.test` (#8245) and gives each verdict `default_rng` of the SHA-256 of the JSON `[seed, baseline, change, measure]`, read as a big-endian integer (ranking ADR 0017). ranx 0.3.21 keeps a verdict apart from the others too: `fisher_randomization_test` calls `np.random.seed(random_seed)` at the start of the test of each pair and metric (`ranx/statistical_tests/fisher_randomization_test.py`, line 27). Every verdict that `compareRuns` gives changes its p and its interval once, and each verdict of a host that gave one generator to many verdicts changes when the host gives each verdict its own stream.

Decision-makers: Ezz, on the test ("I want to follow the others. I cannot invent or guess here", 2026-12-10: the leaders decide); the zukhruf session of #7757 step 2, on a comparison of fewer than two tests, on the draw order and on the tests that set p by script, from the evidence below.

A verdict compares two runs on one name. Its interval and its p came from one paired bootstrap ([ADR 0004](./0004-two-runs-are-compared-by-a-paired-bootstrap-over-their-tests.md), point 7). The p was 2 times the smaller share of the resampled differences on each side of 0. This p is liberal at a small level, and it can be exactly 0.

- Urbano, Lima and Hanjalic (SIGIR 2019, arXiv 1905.11096) measured the tests on IR data with a known null. At n = 50 topics and a level of 0.05, the t-test and the permutation test reject 0.05 of true nulls, and the bootstrap test 0.059 (two-sided). They recommend the t-test for means and the permutation test for other statistics, and they propose to stop using the bootstrap test.
- Smucker, Allan and Carterette (CIKM 2007) "recommend the randomization test as the preferred test in all cases for which it is applicable".
- ranx 0.3.21 `compare()` offers `"fisher"`, a randomization test that swaps the two scores of each query. Its default is Student's t. PyTerrier's `pt.Experiment` defaults to the t-test.
- The probe of #7757 (`probe/type1.mjs 50 3000 1000`, synthetic scores, 50 tests) rejects at a level of 0.05: the bootstrap p 0.054 to 0.058, the permutation p 0.049, the t-test 0.047 to 0.051. At a level of 0.01: the bootstrap p 0.015 to 0.018, the permutation p 0.010, the t-test 0.010 to 0.012. The excess at 0.01 matters, because Holm and the graph of [ADR 0013](./0013-many-changes-are-compared-with-one-baseline-as-one-family-whose-secondary-scores-wait-for-their-primary.md) test at 0.05 / k.

The statistic of this package is a ratio of sums. It is a mean only when each whole and each weight is 1 (ADR 0004, point 3). A t-test tests a difference of means only. So the permutation test is the one test that follows all the leaders for every host. `PairedPermutation` of `@zukhruf/statistics` gives it ([statistics ADR 0006](../../../statistics/docs/adr/0006-the-paired-permutation-test-of-scipy-lives-here.md), step 1 of #7757).

## Decision

A verdict's p is the two-sided p of `PairedPermutation`: `scipy.stats.permutation_test` with `permutation_type='samples'`. The interval stays the percentile interval of the paired bootstrap. `PairedBootstrap` is renamed `PairedComparison`, because it now runs two procedures.

- **The p.** `PairedPermutation` tests x, the units of the baseline, against y, the units of the change, with the statistic of ADR 0004, point 3: the ratio of sums of y minus the ratio of sums of x. Each resample swaps the baseline and the change of each test, or keeps them. When 2^n swap patterns are at most `nResamples`, the test takes every pattern and draws nothing. Else it draws, and it adds 1 to each count and to the divisor, so a drawn p is never 0. `decide(p, observed, higherIsBetter)` stays the result rule (#6367).
- **The interval.** The bootstrap draws as before, so a seeded interval keeps its bits. `resamples` and `nResamples` count the bootstrap's resamples. The verdict has no count of the permutation's resamples: no host reads one.
- **The draw order.** One generator gives both. The bootstrap draws first, then the permutation test. `ManyToOneVerdicts` and `AllPairsVerdicts` keep their order of scores and pairs, and each score draws the bootstrap, then the permutation test.
- **A comparison of fewer than two tests is untested.** scipy's `permutation_test` refuses fewer than two observations, so no p is defined. The verdict is untested and draws nothing. The old p of one test was 0 or 1, and it meant nothing.
- **Untested.** A verdict is untested when the runs have fewer than two tests, when the bootstrap keeps no resample, when either run has no whole on all the tests (the observed difference has no value), or when the permutation test keeps no resample. An untested verdict draws nothing for the permutation test.
- **The option.** `ManyToOneVerdicts` and `AllPairsVerdicts` take `comparison: PairedComparison`, where they took `bootstrap: PairedBootstrap`. No alias keeps the old names.

## Considered Options

- **Keep the bootstrap p.** It is liberal at a small level (Urbano et al. 2019; the probe above), and Holm and the graph carry that excess. It can be 0, which is not a valid p-value.
- **A paired t-test.** `@stdlib/stats-ttest` gives one. The statistic of this package is a ratio of sums, which a t-test cannot test: Smucker et al. say "The t-test is only applicable for measuring the significance of the difference between means".
- **A permutation interval in place of the bootstrap interval.** No leader gives one. ranx, PyTerrier and scipy give a p from the permutation test and no interval.
- **A second generator for the permutation test.** It adds an option that no host needs. One generator in a fixed order repeats a seeded verdict.
- **A p of 1 for one test.** It reports a test that did not run. scipy refuses it.

## Consequences

- Every seeded p changes, and every seeded interval keeps its bits. A host that stored a p from a seed gets another p from the same seed.
- A drawn p is at least 2 / (`nResamples` + 1). A test that set p by script needs at least 11 tests to draw at 1999 resamples (2^11 > 1999).
- A host moves to `PairedComparison` and the option `comparison` (retrieval-eval #7757 step 3; the other hosts in step 4).
- The cost is one statistic per resample more: at 300 tests and 2000 resamples, the permutation test draws 600,000 swaps, as many as the bootstrap draws indices.

## Confirmation

- `src/scoring/paired-comparison.golden.test.ts`: 6 cases of 60 to 121 tests against `fixtures/paired-comparison/generate.py` (NumPy 2.5.4, CPython 3.12.9, run with `uv run --offline --no-project --python 3.12.9 --with numpy==2.5.4`). The script makes the permutation draws in our order after the bootstrap's (`rng.integers(0, 2)` per pair, per resample) and applies the p rule of scipy 1.18.0. Each interval, observed difference and count is the same as in the fixture before this change, to the last bit. Each result is the same. The p values are 0.0310, 0.0010, 0.0010, 0.9695, 0.0010 and 1, where the bootstrap gave 0.025, 0, 0, 0.823, 0 and 1.
- `src/scoring/paired-comparison.test.ts`: the p equals `PairedPermutation`'s p on the units, with the generator after the bootstrap's draws; the interval equals `IidBootstrap` and the interval method on the pairs; a drawn p with no resample as extreme is 2 / 100, not 0; one test is untested and draws nothing; a permutation test that keeps no resample is untested; p = 0.05 is better and 0.051 inconclusive while the interval holds 0.
- The tests that set p by script (`src/scoring/many-to-one-verdicts.test.ts`, `src/report/verdicts.test.ts`) use 11 tests, 9 of them with no whole, and script the swaps: k resamples that swap no pair give p = 2 · (k + 1) / (resamples + 1).
- 7 mutations of `src/scoring/paired-comparison.ts`, each CAUGHT (the write-test skill's `mutate.mjs`, 2026-12-10): no check of one test, the check after the bootstrap's draws, a tested verdict when the permutation keeps no resample, the bootstrap p in place of the permutation p, the permutation drawn before the bootstrap, a permutation with its own draws, and a result read from the interval.
