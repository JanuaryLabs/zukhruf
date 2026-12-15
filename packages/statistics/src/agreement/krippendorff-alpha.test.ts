import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  type DistanceMetric,
  IntervalMetric,
  KrippendorffAlpha,
  NominalMetric,
  OrdinalMetric,
} from '../index.ts';

void test.each([[], [1]], (domain) =>
  test(`KrippendorffAlpha refuses a domain of ${domain.length} values, as krippendorff raises`, () => {
    assert.throws(
      () => new KrippendorffAlpha({ domain, metric: new NominalMetric() }),
      {
        name: 'RangeError',
        message: `Krippendorff's alpha needs at least two values in the domain, not ${domain.length}`,
      },
    );
  }),
);

test('KrippendorffAlpha refuses a value that comes twice in the domain, as the ordinal metric reads its index', () => {
  assert.throws(
    () =>
      new KrippendorffAlpha({
        domain: ['low', 'mid', 'low'],
        metric: new OrdinalMetric(),
      }),
    {
      name: 'RangeError',
      message:
        'Each value of the domain comes once, so 3 values are not 2 values',
    },
  );
});

test('KrippendorffAlpha refuses raters who value another number of units', () => {
  const alpha = new KrippendorffAlpha({
    domain: [0, 1],
    metric: new NominalMetric(),
  });

  assert.throws(
    () =>
      alpha.of([
        [0, 1, 1],
        [0, 1],
      ]),
    {
      name: 'RangeError',
      message:
        'Each rater values the same units, so rater 1 has 2 values, not 3',
    },
  );
});

test('KrippendorffAlpha refuses a value that is not in the domain, as krippendorff raises', () => {
  const alpha = new KrippendorffAlpha({
    domain: [0, 1, 2, 3],
    metric: new IntervalMetric(),
  });

  assert.throws(
    () =>
      alpha.of([
        [0, 1, 2],
        [0, Number.NaN, 2],
      ]),
    {
      name: 'RangeError',
      message:
        'Rater 1 gives NaN to unit 1, which is not a value of the domain',
    },
  );
});

test('KrippendorffAlpha of no raters is undefined, as no unit has two values', () => {
  const alpha = new KrippendorffAlpha({
    domain: [0, 1],
    metric: new NominalMetric(),
  });

  const actual = alpha.of([]);

  assert.equal(actual, undefined);
});

test('KrippendorffAlpha reads the distances of a caller in the order of the domain', () => {
  // A metric of a caller that gives the distances of the nominal metric.
  const nominal: DistanceMetric<string> = {
    distances: (domain) =>
      domain.map((first) => domain.map((second) => (first === second ? 0 : 1))),
  };
  const data = [
    ['a', 'b', 'b', undefined, 'c'],
    ['a', 'b', 'c', 'c', 'c'],
    ['b', 'b', undefined, 'c', 'a'],
  ];

  const actual = new KrippendorffAlpha({
    domain: ['a', 'b', 'c'],
    metric: nominal,
  }).of(data);

  assert.equal(
    actual,
    new KrippendorffAlpha({
      domain: ['a', 'b', 'c'],
      metric: new NominalMetric(),
    }).of(data),
  );
});

test('the interval metric reads numbers, so a domain of strings with it does not compile', () => {
  const build = () =>
    new KrippendorffAlpha({
      domain: ['low', 'high'],
      // @ts-expect-error IntervalMetric is a DistanceMetric<number>.
      metric: new IntervalMetric(),
    });

  assert.equal(typeof build, 'function');
});
