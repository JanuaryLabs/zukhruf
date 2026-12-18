import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { BcaInterval, Linear, Lower } from '../index.ts';

// A jackknife whose u_i have no skew, so the acceleration a is 0.
const symmetric = [1, 2, 3];

test('with no bias and no acceleration, BcaInterval reads the quantiles alpha / 2 and 1 − alpha / 2, as the percentile interval does, from a sorted copy, and leaves the distribution as it is', () => {
  // Half of the distribution lies below 5 and half above, so z0 = 0.
  const distribution = [9, 1, 8, 2, 7, 3, 6, 4, 0, 10];

  const actual = new BcaInterval({ alpha: 0.4, method: new Lower() }).of({
    distribution,
    observed: 5,
    jackknife: symmetric,
  });

  // Sorted, [0, 1, 2, 3, 4, 6, 7, 8, 9, 10]: the lower method reads the
  // index floor(0.2 * 9) = 1 and floor(0.8 * 9) = 7.
  assert.deepEqual([actual?.low, actual?.high], [1, 8]);
  assert.deepEqual(distribution, [9, 1, 8, 2, 7, 3, 6, 4, 0, 10]);
});

test('a resample equal to the observed statistic counts as one half below it, as scipy reads the bias', () => {
  // Below 2: one value, at most 2: three, so the share is (1 + 3) / 8 = 0.5
  // and z0 = 0: the interval is the percentile one.
  const estimate = {
    distribution: [1, 2, 2, 3],
    observed: 2,
    jackknife: symmetric,
  };

  const actual = new BcaInterval({ alpha: 0.5, method: new Linear() }).of(
    estimate,
  );

  assert.deepEqual([actual?.low, actual?.high], [1.75, 2.25]);
});

test('BcaInterval has the level 1 − alpha, and its interval cuts the same estimate again at another alpha, with the same bias, acceleration and quantile method', () => {
  // A skewed jackknife and an observed statistic off the middle, so z0 and a
  // are not 0.
  const estimate = {
    distribution: [9, 1, 8, 2, 7, 3, 6, 4, 0, 10],
    observed: 4.5,
    jackknife: [1, 2, 6],
  };
  const interval = new BcaInterval({ alpha: 0.05, method: new Linear() });

  const cut = interval.of(estimate)?.atAlpha(0.4);

  assert.equal(interval.level, 0.95);
  const direct = new BcaInterval({ alpha: 0.4, method: new Linear() }).of(
    estimate,
  );
  assert.deepEqual([cut?.low, cut?.high], [direct?.low, direct?.high]);
});

test('a distribution whose values are all the same gives that value at both ends, whatever its jackknife and its observed statistic', () => {
  const interval = new BcaInterval({ alpha: 0.05, method: new Linear() });

  const actual = [
    interval.of({ distribution: [3, 3, 3], observed: 3, jackknife: [3, 3] }),
    interval.of({ distribution: [3, 3, 3], observed: 4, jackknife: [1, 5] }),
  ];

  assert.deepEqual(
    actual.map((each) => [each?.low, each?.high]),
    [
      [3, 3],
      [3, 3],
    ],
  );
});

test('a distribution whose values differ only by floating-point noise, numpy.allclose to the first, gives its lowest value at both ends', () => {
  const interval = new BcaInterval({ alpha: 0.05, method: new Linear() });

  const actual = interval.of({
    distribution: [0.20000000000000004, 0.2, 0.20000000000000007],
    observed: 0.2,
    jackknife: symmetric,
  });

  assert.deepEqual([actual?.low, actual?.high], [0.2, 0.2]);
});

void test.each(
  [
    ['all the same', [2, 2, 2]],
    ['equal up to floating-point noise', [0.2, 0.20000000000000004, 0.2]],
    ['one value', [2]],
    ['no value', []],
  ] as const,
  ([name, jackknife]) =>
    test(`a jackknife with ${name} has the acceleration 0, so its interval is the bias-corrected one, as a jackknife with no skew gives`, () => {
      const estimate = {
        distribution: [9, 1, 8, 2, 7, 3, 6, 4, 0, 10],
        observed: 3.5,
      };
      const interval = new BcaInterval({ alpha: 0.05, method: new Linear() });

      const actual = interval.of({ ...estimate, jackknife });

      const corrected = interval.of({ ...estimate, jackknife: symmetric });
      assert.ok(actual);
      assert.deepEqual(
        [actual.low, actual.high],
        [corrected?.low, corrected?.high],
      );
    }),
);

void test.each([0, 5], (observed) =>
  test(`a distribution with a spread has no BCa interval when the observed statistic ${observed} lies beyond every resample, where the bias is infinite`, () => {
    const interval = new BcaInterval({ alpha: 0.05, method: new Linear() });

    const actual = interval.of({
      distribution: [1, 2, 3, 4],
      observed,
      jackknife: symmetric,
    });

    assert.equal(actual, undefined);
  }),
);

test('BcaInterval refuses a distribution with no resample', () => {
  const interval = new BcaInterval({ alpha: 0.05, method: new Linear() });

  assert.throws(
    () => interval.of({ distribution: [], observed: 0, jackknife: symmetric }),
    {
      name: 'RangeError',
      message: 'A BCa interval needs at least one resample',
    },
  );
});

void test.each([0, -0.1, 1.5, Number.NaN], (alpha) =>
  test(`BcaInterval and its interval refuse alpha ${alpha}`, () => {
    const interval = new BcaInterval({ alpha: 0.05, method: new Linear() }).of({
      distribution: [1, 2, 3],
      observed: 2,
      jackknife: symmetric,
    });
    const refusal = {
      name: 'RangeError',
      message: `A BCa interval's alpha is above 0 and at most 1, not ${alpha}`,
    };

    assert.throws(
      () => new BcaInterval({ alpha, method: new Linear() }),
      refusal,
    );
    assert.throws(() => interval?.atAlpha(alpha), refusal);
  }),
);
