import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  ConfidenceInterval,
  Linear,
  Lower,
  PercentileInterval,
} from '../index.ts';

test('PercentileInterval reads its low and its high quantile with its quantile method from a sorted copy, and leaves the distribution as it is', () => {
  const distribution = [10, 9, 100, -1, 2];

  const interval = new PercentileInterval({
    low: 0.2,
    high: 0.8,
    method: new Lower(),
  }).of(distribution);

  // Sorted by value, [-1, 2, 9, 10, 100] (as text it would be [-1, 10, 100,
  // 2, 9]): the lower method reads the index floor(0.8) = 0 and floor(3.2) = 3.
  assert.deepEqual([interval.low, interval.high], [-1, 10]);
  assert.deepEqual(distribution, [10, 9, 100, -1, 2]);
});

void test.each(
  [
    { low: 0.025, high: 0.975, level: 0.95 },
    { low: 0.05, high: 0.95, level: 0.9 },
  ],
  ({ low, high, level }) =>
    test(`a PercentileInterval of the ${low} and the ${high} quantile has the level ${level}`, () => {
      const interval = new PercentileInterval({
        low,
        high,
        method: new Lower(),
      });

      assert.ok(Math.abs(interval.level - level) < 1e-12);
    }),
);

test('PercentileInterval.atAlpha cuts the same distribution with the same quantile method at alpha / 2 and 1 − alpha / 2', () => {
  const distribution = [10, 9, 100, -1, 2, 7, 3, 50, 4, 8];
  const interval = new PercentileInterval({
    low: 0,
    high: 1,
    method: new Lower(),
  });

  const cut = interval.atAlpha(0.4);

  // Sorted, [-1, 2, 3, 4, 7, 8, 9, 10, 50, 100]: the lower method reads the
  // index floor(0.2 * 9) = 1 and floor(0.8 * 9) = 7.
  assert.deepEqual(
    [cut.of(distribution).low, cut.of(distribution).high, cut.level],
    [2, 10, 0.6000000000000001],
  );
});

test('PercentileInterval.atAlpha of 0.05 gives the interval of the 0.025 and the 0.975 quantile to the last bit', () => {
  const distribution = Array.from({ length: 101 }, (_, at) => Math.sqrt(at));
  const linear = (low: number, high: number) =>
    new PercentileInterval({ low, high, method: new Linear() });

  const cut = linear(0, 1).atAlpha(0.05).of(distribution);

  assert.deepEqual(cut, linear(0.025, 0.975).of(distribution));
});

void test.each([-0.1, 1.5, Number.NaN], (alpha) =>
  test(`PercentileInterval.atAlpha refuses alpha ${alpha}`, () => {
    const interval = new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Lower(),
    });

    assert.throws(() => interval.atAlpha(alpha), {
      name: 'RangeError',
      message: `Alpha is from 0 to 1, not ${alpha}`,
    });
  }),
);

test('a confidence interval lies above a value only when its low end is above it, and below a value only when its high end is below it', () => {
  const sides = (low: number, high: number, value: number) => {
    const interval = new ConfidenceInterval(low, high);
    return [interval.isAbove(value), interval.isBelow(value)];
  };

  assert.deepEqual(sides(1, 2, 0), [true, false]);
  assert.deepEqual(sides(-2, -1, 0), [false, true]);
  assert.deepEqual(sides(0, 2, 0), [false, false]);
  assert.deepEqual(sides(-2, 0, 0), [false, false]);
  assert.deepEqual(sides(-1, 2, 0), [false, false]);
  assert.deepEqual(sides(1, 5, 3), [false, false]);
});
