# Influence shows the test that moves a score most when it is left out, not the heaviest test

Changed 2026-12-10, #7501 step 0: Run is Experiment. The scorecard class `Run` is `Experiment`, Braintrust's and LangSmith's word for one scored pass over a dataset, so that "run" can mean the TREC run (test-collections design ADR 0007). `IdentifiedRun` is `IdentifiedExperiment`, whose field is `experiment`, `RunLog#run()` is `RunLog#experiment()`, and `src/scoring/run.ts` is `src/scoring/experiment.ts`. The text below keeps the names of its date.

Status: accepted (2026-11-28, offers-evals #4282). Built in `src/report/influence.ts`.

Status, 2026-11-29 (#6462): `Influence` also takes a `RunPair`, as `FieldDiff` takes one. Its rows are those of the run form, and each gives the difference, change less baseline, that `Verdicts` tests (the observed difference of `PairedBootstrap`), with the test whose leaving out of both runs moves it most, its share of the wholes of both runs, its value in each run and the difference without it. The ranking and the exact sums of points 2 and 3 hold for the difference. On offers-evals' eval-kzy (Haiku) and eval-ove (DeepSeek), DeepSeek's recall lead is +0.046, and without `firstbase.io/rewards` it is +0.012. The last consequence below, that a run pair has no influence section, no longer holds.

## Context

A score per item is a ratio of sums: the parts of every test over the wholes of every test. So it is a mean of the tests' values, each weighted by its share of the whole, and one test with a large whole can carry it. The interval of `Summary` shows that a score is uncertain, but not why.

On offers-evals' eval-kzy (Haiku, 307 tuning pages, 3 epochs each), `values_recall` reads 0.868 [0.792, 0.920], within chance of its bar of 0.88, where precision on the pages with offers reads 0.916 [0.891, 0.937]. Two pages explain the width. `help.clerky.com` holds 13.4% of the 3,015 expected values, and Haiku's answers give 98.8% of them right, so leaving it out moves recall from 0.868 to 0.849 (−0.019). `firstbase.io/rewards` holds 5.2%, and two of Haiku's three answers state no offer (0/52, 49/52, 0/52), so leaving it out moves recall to 0.898 (+0.030), above the bar. On DeepSeek's eval-ove on the same pages, 107 of DeepSeek's 140-value lead in recall are on firstbase. Ezz chose, on 2026-11-28, that the bars stay per value and that the page of a run shows, for each bar, the page that carries it, its share and the score without it.

R's boot package gives each observation's jackknife influence as the change of the statistic when the observation is left out (`jack.after.boot`, Efron 1992), and statsmodels' `OLSInfluence` measures each observation by a leave-one-observation-out loop (DFBETA).

## Decision

1. **`Influence` shows, for each row of `Summary`, the test whose leaving out moves the row's value most**, with its share of the row's whole, its own value, the row's value without it, and the change. A score whose bar is on a slice has a second row on that key's samples, as in `Summary`.
2. **Tests are ranked by the change, not by the share.** The share ranks the tests in the same order for every model, since it is a fact of the labels; the change says which test decides the number of this run. On eval-kzy the share ranks clerky first and hides firstbase, the page that decides the bar.
3. **The value without a test is the sums of the run less the test's unit** (the mean of its epochs times the weight of its case), the unit that `Run#total` and `Bootstrap` add (core ADR 0010). It is exact, and it draws no resamples.
4. **A row with fewer than two tests with a whole shows no test**, since leaving the one out leaves no value.

## Consequences

- The page shows one test for each row. A page that wants the next ones reads the slices or the field diff.
- The change is not tested for chance: it is a fact of the stored answers, as the spread of `RepeatSpread` is (report ADR 0005).
- A run pair has no influence section yet: the share of a paired difference that one test holds is the follow-up.
