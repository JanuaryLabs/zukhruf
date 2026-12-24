import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultRng } from '@zukhruf/random';
import {
  ConfidenceInterval,
  Linear,
  PercentileInterval,
} from '@zukhruf/statistics';

import { Bootstrap, Experiment, Ratio } from '../index.ts';

test('a resample draws the tests of an experiment, not their epochs', () => {
  const experiment = new Experiment();
  experiment.add('a', { ratios: new Map([['recall', new Ratio(1, 1)]]) }, 1);
  experiment.add('a', { ratios: new Map([['recall', new Ratio(0, 1)]]) }, 1);
  experiment.add('a', { ratios: new Map([['recall', new Ratio(0, 1)]]) }, 1);
  experiment.add('b', { ratios: new Map([['recall', new Ratio(0, 1)]]) }, 1);
  const bootstrap = new Bootstrap({
    nResamples: 1,
    // Each draw takes the first unit.
    randomIndex: () => 0,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const interval = bootstrap.interval(experiment, 'recall');

  // The first unit is test a, the mean of its three epochs, drawn twice: 1/3.
  // Its first epoch, drawn four times as a unit of its own, would give 1.
  assert.deepEqual(
    { low: interval?.low, high: interval?.high },
    { low: 1 / 3, high: 1 / 3 },
  );
});

test('the epochs of a test reduce to the mean of their parts and their wholes', () => {
  const experiment = new Experiment();
  experiment.add('a', { ratios: new Map([['recall', new Ratio(1, 1)]]) }, 1);
  experiment.add('a', { ratios: new Map([['recall', new Ratio(0, 3)]]) }, 1);
  experiment.add('b', { ratios: new Map([['recall', new Ratio(1, 1)]]) }, 1);
  const draws = [0, 1];
  const bootstrap = new Bootstrap({
    nResamples: 1,
    randomIndex: () => draws.shift() ?? Number.NaN,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const interval = bootstrap.interval(experiment, 'recall');

  // a is Ratio(0.5, 2) and b is Ratio(1, 1), so a and b give 1.5 / 3 = 0.5.
  // Pooling the epochs of a would give 2 / 5 = 0.4, and the mean of the
  // values of its epochs (0.5 over 1) would give 1.5 / 2 = 0.75.
  assert.deepEqual(
    { low: interval?.low, high: interval?.high },
    { low: 0.5, high: 0.5 },
  );
});

test('the statistic is the ratio of sums of the scored ratios, over as many draws as the experiment has tests', () => {
  const experiment = new Experiment();
  // A page with 65 expected values and 60 of them stated, and a page with one
  // expected value that the answer missed.
  experiment.add('a', { ratios: new Map([['recall', new Ratio(60, 65)]]) }, 1);
  experiment.add('b', { ratios: new Map([['recall', new Ratio(0, 1)]]) }, 1);
  const draws = [0, 1, 0, 0];
  const bootstrap = new Bootstrap({
    nResamples: 2,
    randomIndex: () => draws.shift() ?? Number.NaN,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const interval = bootstrap.interval(experiment, 'recall');

  // The resamples are [a, b], 60 / 66, and [a, a], 120 / 130. The mean of the
  // values would give 0.46 and 0.92; one draw for each resample, 0.92 and 0.92.
  assert.deepEqual(
    { low: interval?.low, high: interval?.high },
    { low: 60 / 66, high: 120 / 130 },
  );
});

test('the weight of the case of a test multiplies its ratio', () => {
  const experiment = new Experiment();
  experiment.add('a', { ratios: new Map([['recall', new Ratio(1, 1)]]) }, 3);
  experiment.add('b', { ratios: new Map([['recall', new Ratio(0, 1)]]) }, 1);
  const draws = [0, 1];
  const bootstrap = new Bootstrap({
    nResamples: 1,
    randomIndex: () => draws.shift() ?? Number.NaN,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const interval = bootstrap.interval(experiment, 'recall');

  // a counts 3 times and b once: 3 / 4. Without the weights, 1 / 2.
  assert.deepEqual(
    { low: interval?.low, high: interval?.high },
    { low: 0.75, high: 0.75 },
  );
});

test('a name that no test of the experiment gives throws, and names the name', () => {
  const experiment = new Experiment();
  experiment.add('a', { ratios: new Map([['recall', new Ratio(1, 1)]]) }, 1);
  const bootstrap = new Bootstrap({
    nResamples: 1,
    randomIndex: () => 0,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  assert.throws(() => bootstrap.interval(experiment, 'precision'), {
    name: 'Error',
    message: 'No scorecard of the experiment gave a ratio named "precision"',
  });
});

test('a test that does not give the name counts as Ratio(0, 0)', () => {
  const experiment = new Experiment();
  // The first test of the experiment does not give the name; a later one does.
  experiment.add('b', { ratios: new Map([['precision', new Ratio(1, 1)]]) }, 1);
  experiment.add('a', { ratios: new Map([['recall', new Ratio(1, 2)]]) }, 1);
  const draws = [0, 1];
  const bootstrap = new Bootstrap({
    nResamples: 1,
    randomIndex: () => draws.shift() ?? Number.NaN,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const interval = bootstrap.interval(experiment, 'recall');

  // b adds nothing to the recall of a and b: 1 / 2. As Ratio(0, 1), 1 / 3.
  assert.deepEqual(
    { low: interval?.low, high: interval?.high },
    { low: 0.5, high: 0.5 },
  );
});

test('an experiment with no tests throws a RangeError', () => {
  const bootstrap = new Bootstrap({
    nResamples: 1,
    randomIndex: () => 0,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  assert.throws(() => bootstrap.interval(new Experiment(), 'recall'), {
    name: 'RangeError',
    message: 'A bootstrap needs at least one item',
  });
});

test('the interval method of the caller reads the statistics in the order of the resamples', () => {
  const experiment = new Experiment();
  experiment.add('a', { ratios: new Map([['recall', new Ratio(60, 65)]]) }, 1);
  experiment.add('b', { ratios: new Map([['recall', new Ratio(0, 1)]]) }, 1);
  const draws = [0, 0, 0, 1];
  const bootstrap = new Bootstrap({
    nResamples: 2,
    randomIndex: () => draws.shift() ?? Number.NaN,
    // An interval of the first and the second statistic, in that order.
    interval: {
      level: 1,
      of: ([first = Number.NaN, second = Number.NaN]) =>
        new ConfidenceInterval(first, second),
    },
  });

  const interval = bootstrap.interval(experiment, 'recall');

  // The resamples are [a, a], 120 / 130, then [a, b], 60 / 66. A minimum and
  // a maximum of its own would give them the other way round.
  assert.deepEqual(
    { low: interval?.low, high: interval?.high },
    { low: 120 / 130, high: 60 / 66 },
  );
});

test('the level of a bootstrap is the level of its interval method', () => {
  const bootstrap = new Bootstrap({
    nResamples: 1,
    randomIndex: () => 0,
    interval: {
      level: 0.8,
      of: () => new ConfidenceInterval(0, 1),
    },
  });

  assert.equal(bootstrap.level, 0.8);
});

test('an experiment where 1 of 10 tests has a whole gives its interval from the resamples that drew that test, and says how many there were', () => {
  const experiment = new Experiment();
  experiment.add('t0', { ratios: new Map([['recall', new Ratio(3, 4)]]) }, 1);
  for (let index = 1; index < 10; index++)
    experiment.add(
      `t${index}`,
      { ratios: new Map([['recall', new Ratio(0, 0)]]) },
      1,
    );
  const generator = defaultRng(42);
  const bootstrap = new Bootstrap({
    nResamples: 2000,
    randomIndex: (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
    interval: new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Linear(),
    }),
  });
  // The same generator again: the resamples whose 10 draws hold test t0.
  const replay = defaultRng(42);
  const drewT0 = Array.from({ length: 2000 }, () =>
    Array.from(
      { length: 10 },
      () => replay.integers(0, 10, 1)[0] ?? Number.NaN,
    ).includes(0),
  ).filter(Boolean).length;

  const interval = bootstrap.interval(experiment, 'recall');

  // Each resample that drew t0 gives 3 / 4 however often it drew it; one
  // that did not has no whole and no value, where Ratio.value would give 0.
  assert.deepEqual(
    {
      low: interval?.low,
      high: interval?.high,
      resamples: interval?.resamples,
      nResamples: interval?.nResamples,
    },
    { low: 0.75, high: 0.75, resamples: drewT0, nResamples: 2000 },
  );
  assert.ok(drewT0 > 0);
  assert.ok(drewT0 < 2000);
});

test('an experiment where no resample draws a test with a whole gives an interval with no value', () => {
  const experiment = new Experiment();
  experiment.add('a', { ratios: new Map([['recall', new Ratio(0, 0)]]) }, 1);
  experiment.add('b', { ratios: new Map([['recall', new Ratio(1, 1)]]) }, 1);
  const bootstrap = new Bootstrap({
    nResamples: 3,
    // Each resample is [a, a].
    randomIndex: () => 0,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

  const interval = bootstrap.interval(experiment, 'recall');

  assert.equal(interval, undefined);
});
