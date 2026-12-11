import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  Counts,
  MeanOf,
  Penalized,
  Ratio,
  Recall,
  SampleAveraged,
  type Scorer,
  ShortfallPenalty,
} from '../index.ts';

// A Matches whose input is its own counts.
const counted = { counts: (counts: Counts) => counts };

// The share of the expected values that the answer misses: lower is better.
const missed: Scorer<Counts> = {
  higherIsBetter: false,
  score: ({ hits, expected }) => new Ratio(expected - hits, expected),
};

void test.each(
  [
    {
      name: 'SampleAveraged',
      wrap: (scorer: Scorer<Counts>) =>
        new SampleAveraged(scorer, { whenEmpty: 0 }),
    },
    {
      name: 'Penalized',
      wrap: (scorer: Scorer<Counts>) =>
        new Penalized(
          scorer,
          new ShortfallPenalty(new Recall(counted), { target: 1, power: 1 }),
        ),
    },
    { name: 'MeanOf', wrap: (scorer: Scorer<Counts>) => new MeanOf(scorer) },
  ],
  ({ name, wrap }) =>
    test(`${name} declares the direction of its scorer`, () => {
      assert.deepEqual(
        [wrap(missed).higherIsBetter, wrap(new Recall(counted)).higherIsBetter],
        [false, true],
      );
    }),
);

test('MeanOf refuses scorers of both directions, as their mean is better in neither', () => {
  assert.throws(
    () => new MeanOf(new Recall(counted), missed),
    /both directions/,
  );
});
