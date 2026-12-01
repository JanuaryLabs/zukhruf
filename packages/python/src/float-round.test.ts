import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { floatRound } from './index.ts';

// CPython 3.12 gave each integer for round() of its float.
void test.each(
  [
    [0.5, 0],
    [1.5, 2],
    [2.5, 2],
    [-0.5, 0],
    [-1.5, -2],
    [2.4999999999999996, 2],
    [1.5000000000000002, 2],
    [3.0000000000000004, 3],
  ] as const,
  ([value, integer]) =>
    test(`floatRound(${value}) is ${integer}, as round(${value}) in Python`, () => {
      assert.equal(floatRound(value) + 0, integer);
    }),
);
