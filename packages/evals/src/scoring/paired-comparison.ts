import {
  type BcaInterval,
  type ConfidenceInterval,
  DifferenceInterval,
  IidBootstrap,
  PairedPermutation,
  std,
} from '@zukhruf/statistics';

import { RatioOfSums } from '../aggregation/ratio-of-sums.ts';
import type { Ratio } from '../aggregation/ratio.ts';
import {
  type Experiment,
  experimentTests,
  pairTests,
  testUnit,
} from './experiment.ts';

// The verdict of a name on two experiments. A tested verdict's result comes
// from its p and the sign of its observed difference (decide), and its interval
// is there to read; an untested verdict has no difference, no interval and no p
// (PairedComparison says when). Both count the tests that the change improves,
// regresses and ties.
export type Verdict = TestedVerdict | UntestedVerdict;

export type TestCounts = {
  readonly name: string;
  readonly improvements: number;
  readonly regressions: number;
  readonly ties: number;
  readonly tests: number;
};

export type TestedVerdict = TestCounts & {
  readonly result: 'better' | 'worse' | 'inconclusive';
  // change − baseline: its observed value and its marginal BCa bootstrap
  // interval, at the level of the comparison's interval (95% in compareRuns),
  // with no correction for the other verdicts of a family.
  readonly difference: DifferenceInterval;
  // The two-sided paired-permutation p of scipy's permutation_test, with no
  // correction. It is never 0.
  readonly p: number;
  // The smallest p that test could give for these tests, whatever their
  // differences (PairedPermutation's smallestP), at most p. When it is above
  // a hypothesis's local level the test cannot reject it: the Verdicts table
  // of the report says so.
  readonly smallestP: number;
  // The bootstrap resamples that the interval comes from: those where both
  // experiments have a value, of the nResamples drawn.
  readonly resamples: number;
  readonly nResamples: number;
  // The value of the name on each experiment over the paired tests: the
  // ratios of sums whose difference is difference.observed, so change −
  // baseline is observed to the last bit (MLflow's baseline_mean and
  // candidate_mean).
  readonly means: { readonly baseline: number; readonly change: number };
  readonly effectSize: EffectSize;
};

// The paired effect size of the verdict's statistic, the ratio-of-sums
// difference: difference.observed over the sample standard deviation (ddof 1)
// of the tests' delta-method terms (Deng, Knoblich and Lu 2018), so it has the
// sign of observed. When every test has weight 1 and whole 1 it is Sakai
// 2014's ES_paired (§3.1.2), MLflow's effect_size: the mean of the tests'
// differences over their deviation. When every term is the same the deviation
// is 0 and the ratio has no value: the effect size is the observed difference
// (ADR 0022).
export type EffectSize =
  | { readonly kind: 'standardized'; readonly value: number }
  | { readonly kind: 'constant'; readonly difference: number };

export type UntestedVerdict = TestCounts & { readonly result: 'untested' };

// A verdict as PairedComparison.draw gives it to a family (ManyToOneVerdicts,
// AllPairsVerdicts). A tested one can cut its bootstrap distribution again at
// another alpha, with the bias, the acceleration and the quantile method of
// its BCa interval, for the simultaneous interval of its hypothesis (ADR 0019,
// ADR 0023). The distribution stays in memory: the verdict, which a family returns and JsonVerdicts
// writes, never holds it.
export type Drawn =
  | {
      readonly verdict: TestedVerdict;
      readonly cut: (alpha: number) => ConfidenceInterval;
    }
  | { readonly verdict: UntestedVerdict };

// The level of every test of a comparison: at or below it a deciding p-value
// counts.
export const ALPHA = 0.05;

// The result of a test that rejected its null hypothesis or not, read in the
// direction of its score: a test that did not reject is inconclusive, and the
// sign of the observed difference of one that did says better or worse.
export const resultOf = (
  rejected: boolean,
  observed: number,
  higherIsBetter: boolean,
): TestedVerdict['result'] => {
  if (!rejected) return 'inconclusive';
  return observed * (higherIsBetter ? 1 : -1) > 0 ? 'better' : 'worse';
};

// The result of a test from the p-value that decides it, read in the
// direction of its score: a difference counts when p is at most 0.05, as a
// level-0.05 test rejects (Casella and Berger 2002, Definition 8.3.26; the
// rule of Holm of @zukhruf/statistics), and its sign says better or worse.
export const decide = (
  p: number,
  observed: number,
  higherIsBetter: boolean,
): TestedVerdict['result'] => resultOf(p <= ALPHA, observed, higherIsBetter);

// An experiment with the id that names it in the verdicts: the info.id of its
// RunLog, which Verdicts of ./report checks against the RunPair it renders.
export type IdentifiedExperiment = {
  readonly id: string;
  readonly experiment: Experiment;
};

// Each experiment of a comparison has its own id: the id names it in the
// verdicts and in each verdict's stream. A RangeError names the first id seen
// twice. ManyToOneVerdicts, AllPairsVerdicts and RiskAwareDecision check
// their experiments with it; the package does not export it.
export const assertOwnIds = (
  experiments: Iterable<IdentifiedExperiment>,
): void => {
  const seen = new Set<string>();
  for (const { id } of experiments) {
    if (seen.has(id))
      throw new RangeError(
        `Two experiments have the id "${id}": each experiment of a comparison has its own id`,
      );
    seen.add(id);
  }
};

// What one verdict compares: the ids of its two experiments and its name.
// PairedComparison gives it to its stream, which returns the random indices
// that the verdict draws.
export type Compared = {
  readonly baseline: string;
  readonly change: string;
  readonly name: string;
};

// One test in the two experiments: its unit in each experiment, the mean of its
// epochs times the weight of its case (testUnit).
type Pair = {
  readonly baseline: Ratio;
  readonly change: Ratio;
};

// The ratio of sums of each side: the means of a tested verdict. No value
// when either has no whole.
const ratioMeans = (
  baseline: readonly Ratio[],
  change: readonly Ratio[],
): TestedVerdict['means'] | undefined => {
  const baselineQuotient = RatioOfSums.of(baseline).ratio.quotient;
  const changeQuotient = RatioOfSums.of(change).ratio.quotient;
  return baselineQuotient === undefined || changeQuotient === undefined
    ? undefined
    : { baseline: baselineQuotient, change: changeQuotient };
};

// The change's mean minus the baseline's, when both means have a value.
const observedOf = (
  means: TestedVerdict['means'] | undefined,
): number | undefined =>
  means === undefined ? undefined : means.change - means.baseline;

// The ratio of sums of the change minus that of the baseline. No value when
// either has no whole.
const differenceOf = (
  baseline: readonly Ratio[],
  change: readonly Ratio[],
): number | undefined => {
  return observedOf(ratioMeans(baseline, change));
};

const pairMeans = (
  pairs: readonly Pair[],
): TestedVerdict['means'] | undefined =>
  ratioMeans(
    pairs.map((pair) => pair.baseline),
    pairs.map((pair) => pair.change),
  );

const pairDifference = (pairs: readonly Pair[]): number | undefined =>
  observedOf(pairMeans(pairs));

// The delta-method term of each test in a side's ratio of sums R = Σn / Σd
// (Deng, Knoblich and Lu 2018, "Applying the Delta Method in Metric
// Analytics", KDD): (n − R·d) / d̄, where n and d are the part and the whole of
// the test's unit and d̄ = Σd / tests. A test with no whole adds its part only,
// as it does to the sums.
const linearized = (
  units: readonly Ratio[],
  quotient: number,
): ((unit: Ratio) => number) => {
  const average = RatioOfSums.of(units).ratio.whole / units.length;
  return (unit) => (unit.part - quotient * unit.whole) / average;
};

// The effect size of a tested verdict (EffectSize), from its paired tests (two
// or more) and its means. Each test's term is its change term minus its
// baseline term (linearized): terms equal up to floating-point noise, as
// MLflow's paired comparison reads a constant difference (numpy.allclose of
// each and the first, rtol 1e-9 and atol 1e-12), are the constant kind with
// the observed difference; read before the deviation, which noise would leave
// just above 0.
const pairedEffectSize = (
  pairs: readonly Pair[],
  means: TestedVerdict['means'],
): EffectSize => {
  const observed = means.change - means.baseline;
  const change = linearized(
    pairs.map((pair) => pair.change),
    means.change,
  );
  const baseline = linearized(
    pairs.map((pair) => pair.baseline),
    means.baseline,
  );
  const terms = pairs.map(
    (pair) => change(pair.change) - baseline(pair.baseline),
  );
  const [first = 0] = terms;
  if (
    terms.every(
      (each) => Math.abs(each - first) <= 1e-12 + 1e-9 * Math.abs(first),
    )
  )
    return { kind: 'constant', difference: observed };
  return { kind: 'standardized', value: observed / std(terms, { ddof: 1 }) };
};

// The tests of the two experiments, paired by test id in the order of the
// baseline's first adds (pairTests).
const joinedTests = (
  baseline: Experiment,
  change: Experiment,
  name: string,
): ReturnType<typeof pairTests> => {
  const joined = pairTests(baseline, change, 'A paired comparison');
  const baselineTests = experimentTests(baseline);
  const changeTests = experimentTests(change);
  for (const [side, tests] of [
    ['baseline', baselineTests],
    ['change', changeTests],
  ] as const)
    if (!tests.values().some((test) => test.gives(name)))
      throw new Error(
        `No scorecard of the ${side} experiment gave a ratio named "${name}"`,
      );
  return joined;
};

// Two experiments on the same tests, compared on a name (ADR 0004, ADR 0014).
// The statistic is the ratio of sums of the name over the change minus the same
// over the baseline. Its interval is the paired bootstrap's (Koehn 2004): each
// resample draws as many tests as there are, with replacement, and the
// interval is the BCa interval of the comparison (BcaInterval of
// @zukhruf/statistics, scipy.stats.bootstrap's default method; ADR 0023),
// whose jackknife leaves out one test at a time. Its p is the
// paired permutation test's (PairedPermutation of @zukhruf/statistics, scipy's
// permutation_test with permutation_type='samples'): each resample swaps the
// baseline and the change of each test, or keeps them. The result is decide(p,
// observed), in the direction of the name, not the side of 0 that the interval
// lies on (#6367). A resample of either kind where an experiment has no whole
// has no difference and is left out (#6267).
//
// A verdict is untested in five cases: the experiments have fewer than two
// tests (a permutation test needs two pairs, as scipy's does), the bootstrap
// kept no resample, either experiment has no whole on all the tests, so the
// observed difference has no value, the permutation test kept no resample, or
// the BCa interval has no value: the observed difference lies beyond every
// resample (ADR 0023). The jackknife leaves out one test at a time; a
// test whose leaving out leaves an experiment with no whole has no jackknife
// difference and is left out of the jackknife, as a bootstrap resample with
// no difference is left out of the distribution (#6267). A jackknife with no
// spread or fewer than two values gives the bias-corrected interval
// (statistics ADR 0010).
// Fewer than two tests ask for no stream and draw nothing.
//
// Each verdict draws from its own stream: the caller's stream gives one for the
// ids of its two experiments and its name, and the verdict asks for it once
// (#8224). So a verdict depends on its own tests and its stream only, never on
// the other verdicts that a caller draws before it. The bootstrap draws first
// and the permutation test next, from that stream. A verdict that the bootstrap
// leaves untested draws nothing for the permutation test.
export class PairedComparison {
  readonly #stream: (compared: Compared) => (n: number) => number;
  readonly #interval: BcaInterval;
  readonly #nResamples: number;

  constructor({
    nResamples,
    stream,
    interval,
  }: {
    readonly nResamples: number;
    readonly stream: (compared: Compared) => (n: number) => number;
    readonly interval: BcaInterval;
  }) {
    this.#stream = stream;
    this.#interval = interval;
    this.#nResamples = nResamples;
  }

  verdict(
    baseline: IdentifiedExperiment,
    change: IdentifiedExperiment,
    name: string,
    direction: { readonly higherIsBetter: boolean },
  ): Verdict {
    return this.draw(baseline, change, name, direction).verdict;
  }

  // The verdict, and for a tested one the cut of its bootstrap distribution
  // at any alpha above 0: its BCa interval at alpha
  // (BcaConfidenceInterval#atAlpha).
  draw(
    baseline: IdentifiedExperiment,
    change: IdentifiedExperiment,
    name: string,
    { higherIsBetter }: { readonly higherIsBetter: boolean },
  ): Drawn {
    const joined = joinedTests(baseline.experiment, change.experiment, name);
    const pairs = joined.map((test): Pair => ({
      baseline: testUnit(test.baseline, name),
      change: testUnit(test.change, name),
    }));
    const direction = higherIsBetter ? 1 : -1;
    const differences = joined.map(
      (test) => test.change.mean(name).value - test.baseline.mean(name).value,
    );
    const signs = differences.map((each) => Math.sign(each * direction));
    const counts: TestCounts = {
      name,
      improvements: signs.filter((sign) => sign > 0).length,
      regressions: signs.filter((sign) => sign < 0).length,
      ties: signs.filter((sign) => sign === 0).length,
      tests: pairs.length,
    };
    const untested = {
      verdict: { ...counts, result: 'untested' },
    } as const satisfies Drawn;
    if (pairs.length < 2) return untested;
    const randomIndex = this.#stream({
      baseline: baseline.id,
      change: change.id,
      name,
    });
    const nResamples = this.#nResamples;
    const distribution = new IidBootstrap({
      nResamples,
      randomIndex,
    }).distribution(pairs, pairDifference);
    const means = pairMeans(pairs);
    if (means === undefined || distribution.length === 0) return untested;
    const observed = means.change - means.baseline;
    const permutation = new PairedPermutation({ nResamples, randomIndex }).test(
      pairs.map((pair) => pair.baseline),
      pairs.map((pair) => pair.change),
      differenceOf,
    );
    if (permutation === undefined) return untested;
    const jackknife = pairs
      .map((_, at) => pairDifference(pairs.toSpliced(at, 1)))
      .filter((value) => value !== undefined);
    const interval = this.#interval.of({ distribution, observed, jackknife });
    if (interval === undefined) return untested;
    return {
      verdict: {
        ...counts,
        result: decide(permutation.p, observed, higherIsBetter),
        difference: new DifferenceInterval(
          interval.low,
          interval.high,
          observed,
        ),
        p: permutation.p,
        smallestP: permutation.smallestP,
        resamples: distribution.length,
        nResamples,
        means,
        effectSize: pairedEffectSize(pairs, means),
      },
      cut: (alpha) => interval.atAlpha(alpha),
    };
  }
}
