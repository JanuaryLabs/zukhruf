import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { kendallTauB } from '../index.ts';

test('kendallTauB refuses x and y of different lengths, which are not paired', () => {
  assert.throws(() => kendallTauB([1, 2, 3], [1, 2]), {
    name: 'RangeError',
    message: 'x and y are paired, so they have the same length, not 3 and 2',
  });
});

void test.each(
  [
    { x: [1, Number.NaN, 3], y: [1, 2, 3], name: 'x', index: 1 },
    { x: [1, 2, 3], y: [1, 2, Number.NaN], name: 'y', index: 2 },
  ],
  ({ x, y, name, index }) =>
    test(`kendallTauB refuses NaN in ${name}, where scipy gives NaN`, () => {
      assert.throws(() => kendallTauB(x, y), {
        name: 'RangeError',
        message: `${name} has NaN at index ${index}, not a value`,
      });
    }),
);

test('kendallTauB ranks Infinity above every number and ties it with Infinity', () => {
  const actual = kendallTauB(
    [1, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, 2],
    [1, 4, 4, 2],
  );

  assert.deepEqual(actual, kendallTauB([1, 3, 3, 2], [1, 4, 4, 2]));
});

test('kendallTauB gives the same result for x and y in any order of the pairs', () => {
  const x = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3];
  const y = [2, 7, 1, 8, 2, 8, 1, 8, 2, 8];
  const order = [4, 0, 9, 2, 7, 1, 8, 3, 6, 5];

  const actual = kendallTauB(
    order.map((i) => x[i] ?? 0),
    order.map((i) => y[i] ?? 0),
  );

  assert.deepEqual(actual, kendallTauB(x, y));
});
