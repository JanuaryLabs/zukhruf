import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import fixture from '../fixtures/permutation/expected.json' with { type: 'json' };
import { PairedPermutation, mean, sum } from '../index.ts';

const statistics: Record<
  string,
  (x: readonly number[], y: readonly number[]) => number
> = {
  'mean(x) - mean(y)': (x, y) => mean(x) - mean(y),
  'sum(x) / sum(y)': (x, y) => sum(x) / sum(y),
  'max(x) - min(y)': (x, y) => Math.max(...x) - Math.min(...y),
};

// fixtures/permutation/expected.json holds the result of scipy 1.18.0
// permutation_test(permutation_type="samples", alternative="two-sided") for
// each case, and as smallestP the pvalue scipy gives the most extreme
// arrangement of the pairs; permutation/generate.py makes it. Every case has
// 2^n <= nResamples, so scipy takes every swap pattern and the result has no
// random part.
void test.each(
  fixture.cases,
  ({ case: name, statistic, nResamples, x, y, expected }) =>
    test(`PairedPermutation gives the statistic, p, smallestP and null distribution of scipy's permutation_test for "${name}", to the last bit, and draws no random index`, () => {
      const permutation = new PairedPermutation({
        nResamples,
        randomIndex: () => {
          throw new Error('An exact test draws no random index');
        },
      });
      const of = statistics[statistic];
      assert.ok(of, `No statistic is named ${statistic}`);

      const actual = permutation.test(x, y, of);

      assert.deepEqual(actual, expected);
    }),
);
