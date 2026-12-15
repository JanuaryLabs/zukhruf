import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import {
  IidBootstrap,
  Linear,
  PairedPermutation,
  PercentileInterval,
} from '@zukhruf/statistics';

import {
  Experiment,
  PairedComparison,
  Precision,
  Ratio,
  RatioOfSums,
  Recall,
  ScorerSet,
  type Verdict,
  decide,
} from '../index.ts';
import { TreeWalk, ValueMatches, ValueVarsCase } from '../structured/index.ts';

const scorer = new ScorerSet(
  { recall: new Recall(new ValueMatches()) },
  { comparer: new TreeWalk() },
);
const scorecard = scorer.score(
  { a: 1 },
  new ValueVarsCase().from({ expected: { a: 1 } }),
);
const paired = new PairedComparison({
  nResamples: 10,
  stream: () => () => 0,
  interval: new PercentileInterval({
    low: 0.025,
    high: 0.975,
    method: new Linear(),
  }),
});

test('an experiment refuses a second epoch of a test with another weight, because the weight belongs to the case', () => {
  const experiment = new Experiment();
  experiment.add('t1', scorecard, 2);

  assert.throws(() => experiment.add('t1', scorecard, 1), {
    name: 'RangeError',
    message:
      'Test "t1" has the weight 2, not 1: the weight belongs to the case',
  });
});

test('an experiment takes the ratios of a scorecard alone, so a host that scores without a scorer of this package adds its own numbers', () => {
  const recall = (value: number) => ({
    ratios: new Map([['recall', new Ratio(value, 1)]]),
  });
  const baseline = new Experiment();
  const change = new Experiment();
  for (const id of ['t1', 't2']) {
    baseline.add(id, recall(0), 1);
    change.add(id, recall(1), 1);
  }

  const verdict = paired.verdict(
    { id: 'baseline', experiment: baseline },
    { id: 'change', experiment: change },
    'recall',
    {
      higherIsBetter: true,
    },
  );

  assert.ok(verdict.result !== 'untested');
  assert.equal(verdict.difference.observed, 1);
  assert.equal(verdict.improvements, 2);
});

test('a paired comparison refuses two experiments that do not have the same tests, and names each test id of one experiment only', () => {
  const baseline = new Experiment();
  const change = new Experiment();
  for (const id of ['t1', 't2', 't3']) baseline.add(id, scorecard, 1);
  for (const id of ['t4', 't2']) change.add(id, scorecard, 1);

  assert.throws(
    () =>
      paired.verdict(
        { id: 'baseline', experiment: baseline },
        { id: 'change', experiment: change },
        'recall',
        { higherIsBetter: true },
      ),
    {
      name: 'RangeError',
      message:
        'A paired comparison needs the same test ids in the baseline and the change. Not in both: t1, t3, t4',
    },
  );
});

test('a paired comparison refuses a test whose weight in the change is not its weight in the baseline', () => {
  const baseline = new Experiment();
  const change = new Experiment();
  baseline.add('t1', scorecard, 1);
  baseline.add('t2', scorecard, 1);
  change.add('t1', scorecard, 1);
  change.add('t2', scorecard, 3);

  assert.throws(
    () =>
      paired.verdict(
        { id: 'baseline', experiment: baseline },
        { id: 'change', experiment: change },
        'recall',
        { higherIsBetter: true },
      ),
    {
      name: 'RangeError',
      message:
        'A test has the same weight in the baseline and the change. Other weights: t2 (1 and 3)',
    },
  );
});

test('a paired comparison names the experiment that gives no ratio of the name', () => {
  const precision = new ScorerSet(
    { precision: new Precision(new ValueMatches()) },
    { comparer: new TreeWalk() },
  ).score({ a: 1 }, new ValueVarsCase().from({ expected: { a: 1 } }));
  const recallExperiment = new Experiment();
  const precisionExperiment = new Experiment();
  recallExperiment.add('t1', scorecard, 1);
  precisionExperiment.add('t1', precision, 1);

  assert.throws(
    () =>
      paired.verdict(
        { id: 'precision', experiment: precisionExperiment },
        { id: 'recall', experiment: recallExperiment },
        'recall',
        {
          higherIsBetter: true,
        },
      ),
    {
      name: 'Error',
      message:
        'No scorecard of the baseline experiment gave a ratio named "recall"',
    },
  );
  assert.throws(
    () =>
      paired.verdict(
        { id: 'recall', experiment: recallExperiment },
        { id: 'precision', experiment: precisionExperiment },
        'recall',
        {
          higherIsBetter: true,
        },
      ),
    {
      name: 'Error',
      message:
        'No scorecard of the change experiment gave a ratio named "recall"',
    },
  );
});

test('the difference of a paired comparison weighs each test by the weight of its case', () => {
  const recall = (ratio: Ratio) => ({ ratios: new Map([['recall', ratio]]) });
  const baseline = new Experiment();
  const change = new Experiment();
  baseline.add('t1', recall(new Ratio(1, 2)), 3);
  change.add('t1', recall(new Ratio(2, 2)), 3);
  baseline.add('t2', recall(new Ratio(2, 2)), 1);
  change.add('t2', recall(new Ratio(0, 2)), 1);

  const verdict = paired.verdict(
    { id: 'baseline', experiment: baseline },
    { id: 'change', experiment: change },
    'recall',
    {
      higherIsBetter: true,
    },
  );

  // Weighted: the change is (6 + 0) / (6 + 2) = 0.75 and the baseline
  // (3 + 2) / (6 + 2) = 0.625; with no weights it would be 0.5 − 0.75.
  assert.ok(verdict.result !== 'untested');
  assert.equal(verdict.difference.observed, 0.125);
});

test('a bootstrap resample where an experiment has no whole is left out, and the interval comes from the resamples that are left', () => {
  const recall = (part: number, whole: number) => ({
    ratios: new Map([['recall', new Ratio(part, whole)]]),
  });
  const baseline = new Experiment();
  const change = new Experiment();
  baseline.add('t1', recall(0, 0), 1);
  change.add('t1', recall(0, 0), 1);
  baseline.add('t2', recall(0, 1), 1);
  change.add('t2', recall(1, 1), 1);
  baseline.add('t3', recall(1, 1), 1);
  change.add('t3', recall(0, 1), 1);
  // The bootstrap: [t1, t1, t1] has no whole; [t2, t2, t2] gives +1,
  // [t3, t3, t3] −1 and [t2, t2, t1] +1. Then the permutation test's 4
  // resamples of 3 pairs, which swap no pair.
  const draws = [
    0,
    0,
    0,
    1,
    1,
    1,
    2,
    2,
    2,
    1,
    1,
    0,
    ...Array.from({ length: 4 * 3 }, () => 0),
  ];
  const comparison = new PairedComparison({
    nResamples: 4,
    stream: () => () => draws.shift() ?? Number.NaN,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const verdict = comparison.verdict(
    { id: 'baseline', experiment: baseline },
    { id: 'change', experiment: change },
    'recall',
    {
      higherIsBetter: true,
    },
  );

  assert.ok(verdict.result !== 'untested');
  assert.deepEqual(
    {
      resamples: verdict.resamples,
      nResamples: verdict.nResamples,
      low: verdict.difference.low,
      high: verdict.difference.high,
    },
    { resamples: 3, nResamples: 4, low: -1, high: 1 },
  );
});

test('a paired comparison where no bootstrap resample gives both experiments a whole gives an untested verdict, with no difference, interval or p', () => {
  const recall = (part: number, whole: number) => ({
    ratios: new Map([['recall', new Ratio(part, whole)]]),
  });
  const baseline = new Experiment();
  const change = new Experiment();
  baseline.add('t1', recall(0, 0), 1);
  change.add('t1', recall(0, 0), 1);
  baseline.add('t2', recall(1, 1), 1);
  change.add('t2', recall(0, 1), 1);
  const comparison = new PairedComparison({
    nResamples: 2,
    // Each resample is [t1, t1].
    stream: () => () => 0,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const verdict = comparison.verdict(
    { id: 'baseline', experiment: baseline },
    { id: 'change', experiment: change },
    'recall',
    {
      higherIsBetter: true,
    },
  );

  assert.deepEqual(verdict, {
    name: 'recall',
    result: 'untested',
    improvements: 0,
    regressions: 1,
    ties: 1,
    tests: 2,
  });
});

test('a paired comparison where no resample of the permutation test gives both experiments a whole gives an untested verdict', () => {
  const recall = (part: number, whole: number) => ({
    ratios: new Map([['recall', new Ratio(part, whole)]]),
  });
  const baseline = new Experiment();
  const change = new Experiment();
  baseline.add('t1', recall(1, 1), 1);
  change.add('t1', recall(0, 0), 1);
  baseline.add('t2', recall(0, 0), 1);
  change.add('t2', recall(1, 1), 1);
  // The bootstrap's 3 resamples are [t1, t2], which give both experiments a
  // whole. 2^2 swap patterns are more than 3 resamples, so the permutation test
  // draws, and each of its resamples swaps t1 alone, which leaves the baseline
  // with no whole.
  const draws = [0, 1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0];
  const comparison = new PairedComparison({
    nResamples: 3,
    stream: () => () => draws.shift() ?? Number.NaN,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const verdict = comparison.verdict(
    { id: 'baseline', experiment: baseline },
    { id: 'change', experiment: change },
    'recall',
    {
      higherIsBetter: true,
    },
  );

  assert.deepEqual(
    { verdict, left: draws.length },
    {
      verdict: {
        name: 'recall',
        result: 'untested',
        improvements: 1,
        regressions: 1,
        ties: 0,
        tests: 2,
      },
      left: 0,
    },
  );
});

test('a paired comparison on one test is untested and draws nothing, since a permutation test needs two pairs', () => {
  const recall = (part: number) => ({
    ratios: new Map([['recall', new Ratio(part, 1)]]),
  });
  const baseline = new Experiment();
  const change = new Experiment();
  baseline.add('t1', recall(0), 1);
  change.add('t1', recall(1), 1);
  const comparison = new PairedComparison({
    nResamples: 10,
    stream: () => () => {
      throw new Error('A comparison on one test draws nothing');
    },
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const verdict = comparison.verdict(
    { id: 'baseline', experiment: baseline },
    { id: 'change', experiment: change },
    'recall',
    {
      higherIsBetter: true,
    },
  );

  assert.deepEqual(verdict, {
    name: 'recall',
    result: 'untested',
    improvements: 1,
    regressions: 0,
    ties: 0,
    tests: 1,
  });
});

test('an untested verdict cannot hold a difference, an interval or a p', () => {
  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  const untested: Verdict = {
    name: 'recall',
    result: 'untested',
    improvements: 0,
    regressions: 0,
    ties: 0,
    tests: 0,
    // @ts-expect-error An untested verdict has no p.
    p: 0.5,
  };

  assert.equal(untested.result, 'untested');
});

// 30 tests of one epoch and weight 1, so the unit of each test is its ratio.
const seededExperiments = () => {
  const values = defaultRng(19);
  const value = () => values.random(1)[0] ?? Number.NaN;
  const baseline: Ratio[] = [];
  const change: Ratio[] = [];
  for (let at = 0; at < 30; at += 1) {
    const before = value();
    baseline.push(new Ratio(before, 1));
    change.push(new Ratio(before + (value() - 0.4) * 0.3, 1));
  }
  const experimentOf = (ratios: readonly Ratio[]) => {
    const experiment = new Experiment();
    for (const [at, ratio] of ratios.entries())
      experiment.add(`q${at}`, { ratios: new Map([['ndcg', ratio]]) }, 1);
    return experiment;
  };
  return {
    baseline,
    change,
    experiments: [
      { id: 'baseline', experiment: experimentOf(baseline) },
      { id: 'change', experiment: experimentOf(change) },
    ] as const,
  };
};

const quotient = (ratios: readonly Ratio[]) =>
  RatioOfSums.of(ratios).ratio.quotient ?? Number.NaN;

const percentile = new PercentileInterval({
  low: 0.025,
  high: 0.975,
  method: new Linear(),
});

test("a verdict's p is the p of PairedPermutation on the units of the two experiments, drawn from the generator after the bootstrap's draws", () => {
  const { baseline, change, experiments } = seededExperiments();
  const generator = defaultRng(5);
  const comparison = new PairedComparison({
    nResamples: 500,
    stream: () => (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
    interval: percentile,
  });
  const replay = defaultRng(5);
  for (let draw = 0; draw < 500 * 30; draw += 1) replay.integers(0, 30, 1);
  const permutation = new PairedPermutation({
    nResamples: 500,
    randomIndex: (n) => replay.integers(0, n, 1)[0] ?? Number.NaN,
  }).test(baseline, change, (x, y) => quotient(y) - quotient(x));

  const verdict = comparison.verdict(...experiments, 'ndcg', {
    higherIsBetter: true,
  });

  assert.ok(verdict.result !== 'untested');
  assert.equal(verdict.p, permutation.p);
});

test("a verdict's smallestP is the smallestP of PairedPermutation: with every swap pattern of 3 tests, the p of the most extreme arrangement, 2 / 2^3", () => {
  // 2^3 swap patterns are at most the 8 resamples, so the test is exact.
  const comparison = new PairedComparison({
    nResamples: 8,
    stream: () => () => 0,
    interval: percentile,
  });
  const experiment = (values: readonly number[]) => {
    const built = new Experiment();
    for (const [at, value] of values.entries())
      built.add(
        `q${at}`,
        { ratios: new Map([['ndcg', new Ratio(value, 1)]]) },
        1,
      );
    return built;
  };

  const verdict = comparison.verdict(
    { id: 'baseline', experiment: experiment([0.5, 0.1, 0.9]) },
    { id: 'change', experiment: experiment([0.2, 0.6, 0.3]) },
    'ndcg',
    { higherIsBetter: true },
  );

  // The differences -0.3, 0.5 and -0.6 reach -0.4 or below in 3 of the 8
  // patterns, so p is 2 × 3 / 8; only ±1.4 reaches the extreme.
  assert.ok(verdict.result !== 'untested');
  assert.deepEqual(
    { p: verdict.p, smallestP: verdict.smallestP },
    { p: 0.75, smallestP: 2 / 2 ** 3 },
  );
});

test('a verdict asks stream for the stream of the ids of its two experiments and its name, so an earlier verdict moves no later one', () => {
  const { experiments } = seededExperiments();
  const asked: unknown[] = [];
  const comparison = new PairedComparison({
    nResamples: 50,
    stream: (compared) => {
      asked.push(compared);
      const generator = defaultRng(5);
      return (n) => generator.integers(0, n, 1)[0] ?? Number.NaN;
    },
    interval: percentile,
  });
  const [baseline, change] = experiments;

  const first = comparison.verdict(baseline, change, 'ndcg', {
    higherIsBetter: true,
  });
  const second = comparison.verdict(baseline, change, 'ndcg', {
    higherIsBetter: true,
  });

  // One generator for both verdicts would move the second; its own stream
  // repeats the first.
  assert.deepEqual(
    { asked, second },
    {
      asked: [
        { baseline: 'baseline', change: 'change', name: 'ndcg' },
        { baseline: 'baseline', change: 'change', name: 'ndcg' },
      ],
      second: first,
    },
  );
});

test("a verdict's interval is the percentile interval of IidBootstrap on the pairs of units, drawn first", () => {
  const { baseline, change, experiments } = seededExperiments();
  const generator = defaultRng(5);
  const comparison = new PairedComparison({
    nResamples: 500,
    stream: () => (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
    interval: percentile,
  });
  const replay = defaultRng(5);
  const interval = new IidBootstrap({
    nResamples: 500,
    randomIndex: (n) => replay.integers(0, n, 1)[0] ?? Number.NaN,
  }).interval(
    baseline.map((before, at) => [before, change[at] ?? before] as const),
    (pairs) =>
      quotient(pairs.map(([, after]) => after)) -
      quotient(pairs.map(([before]) => before)),
    percentile,
  );

  const verdict = comparison.verdict(...experiments, 'ndcg', {
    higherIsBetter: true,
  });

  assert.ok(verdict.result !== 'untested');
  assert.deepEqual(
    {
      low: verdict.difference.low,
      high: verdict.difference.high,
      resamples: verdict.resamples,
    },
    {
      low: interval.low,
      high: interval.high,
      resamples: interval.resamples,
    },
  );
});

test('the p of a drawn permutation test is never 0: with no resample as extreme as the experiments themselves it is 2 / (resamples + 1)', () => {
  const recall = (part: number) => ({
    ratios: new Map([['recall', new Ratio(part, 1)]]),
  });
  const baseline = new Experiment();
  const change = new Experiment();
  for (let at = 0; at < 11; at += 1) {
    baseline.add(`t${at}`, recall(0), 1);
    change.add(`t${at}`, recall(1), 1);
  }
  // 2^11 swap patterns are more than 99 resamples, so the test draws; each
  // resample swaps every pair and gives −1, against the observed +1.
  const comparison = new PairedComparison({
    nResamples: 99,
    stream: () => () => 1,
    interval: percentile,
  });

  const verdict = comparison.verdict(
    { id: 'baseline', experiment: baseline },
    { id: 'change', experiment: change },
    'recall',
    {
      higherIsBetter: true,
    },
  );

  assert.ok(verdict.result !== 'untested');
  assert.deepEqual(
    { p: verdict.p, result: verdict.result },
    { p: 2 / 100, result: 'better' },
  );
});

// The bootstrap asks for an index of 11 tests and the permutation test for a
// swap of 2. The first `against` bootstrap resamples draw t1 alone and the
// others t2 alone; the first `extreme` permutation resamples swap no pair and
// the others swap every pair.
const twoScripts = (against: number, extreme: number) => {
  let bootstrapped = 0;
  let permuted = 0;
  const bootstrapIndex = () =>
    Math.floor(bootstrapped++ / 11) < against ? 0 : 1;
  const swap = () => (Math.floor(permuted++ / 11) < extreme ? 0 : 1);
  return (n: number) => (n === 2 ? swap() : bootstrapIndex());
};

// t1 falls by 1 and t2 to t11 rise by 0.01 (99 of 100 to 100 of 100), so the
// change is (0 + 10 · 100) / 1001 against (1 + 10 · 99) / 1001: +9/1001. A
// bootstrap resample of t1 alone is −1 and one of t2 alone +0.01: with 50 of
// 1999 resamples at −1, NumPy's linear 2.5% quantile sits at position
// 1998 · 0.025 = 49.95, between the 50th (−1) and the 51st (+0.01), so the
// interval holds 0. A permutation resample that swaps no pair gives the
// observed difference, and one that swaps every pair its negative: with
// `extreme` of 1999 resamples that swap no pair, p = 2 · (extreme + 1) / 2000,
// 0.05 at 49 and 0.051 at 50.
void test.each(
  [
    { extreme: 49, higherIsBetter: true, p: 0.05, result: 'better' },
    { extreme: 49, higherIsBetter: false, p: 0.05, result: 'worse' },
    { extreme: 50, higherIsBetter: true, p: 0.051, result: 'inconclusive' },
    { extreme: 50, higherIsBetter: false, p: 0.051, result: 'inconclusive' },
  ] as const,
  ({ extreme, higherIsBetter, p, result }) =>
    test(`a paired comparison with a p of ${p} reads ${result} with higherIsBetter ${higherIsBetter}, by its p and not by its interval, which holds 0`, () => {
      const recall = (part: number, whole: number) => ({
        ratios: new Map([['recall', new Ratio(part, whole)]]),
      });
      const baseline = new Experiment();
      const change = new Experiment();
      baseline.add('t1', recall(1, 1), 1);
      change.add('t1', recall(0, 1), 1);
      for (let at = 2; at <= 11; at += 1) {
        baseline.add(`t${at}`, recall(99, 100), 1);
        change.add(`t${at}`, recall(100, 100), 1);
      }
      const comparison = new PairedComparison({
        nResamples: 1999,
        stream: () => twoScripts(50, extreme),
        interval: percentile,
      });

      const verdict = comparison.verdict(
        { id: 'baseline', experiment: baseline },
        { id: 'change', experiment: change },
        'recall',
        {
          higherIsBetter,
        },
      );

      assert.ok(verdict.result !== 'untested');
      const { observed, low, high } = verdict.difference;
      assert.deepEqual(
        {
          result: verdict.result,
          p: verdict.p,
          holdsZero: low < 0 && high > 0,
          decided: decide(verdict.p, observed, higherIsBetter),
        },
        { result, p, holdsZero: true, decided: result },
      );
    }),
);
