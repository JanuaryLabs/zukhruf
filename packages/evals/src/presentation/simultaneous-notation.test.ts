import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { type SimultaneousInterval, simultaneousNotation } from '../index.ts';

void test.each(
  [
    {
      interval: { bounds: 'both', level: 0.975, low: 0.001, high: 0.049 },
      notation: '[+0.001, +0.049] at 97.5%',
    },
    {
      interval: { bounds: 'both', level: 0.95 - 0.05, low: -0.25, high: 0 },
      notation: '[-0.250, 0.000] at 90%',
    },
    {
      interval: { bounds: 'both', level: 1 - 0.05 / 128, low: -0.1, high: 0.1 },
      notation: '[-0.100, +0.100] at 99.96%',
    },
    {
      interval: { bounds: 'both', level: 0.99995, low: -0.1, high: 0.1 },
      notation: '[-0.100, +0.100] at 99.995%',
    },
    { interval: { bounds: 'none' }, notation: '(−∞, ∞)' },
    { interval: { bounds: 'low', low: 0 }, notation: '[0, ∞)' },
    { interval: { bounds: 'high', high: 0 }, notation: '(−∞, 0]' },
  ] satisfies readonly {
    interval: SimultaneousInterval;
    notation: string;
  }[],
  ({ interval, notation }) =>
    test(`simultaneousNotation writes ${JSON.stringify(interval)} as ${notation}`, () => {
      assert.equal(simultaneousNotation(interval), notation);
    }),
);
