import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { BcaInterval, Linear } from '@zukhruf/statistics';

import {
  Experiment,
  PairedComparison,
  Ratio,
  type Scorecard,
} from '../index.ts';

// fixtures/paired-comparison/expected.json holds the paired comparison of the
// README ("Compare two experiments") as NumPy 2.5.4 and CPython 3.12.9 compute
// it: generate.py makes it, the bootstrap's draws first and the permutation
// test's next, from one generator, with the p rule of scipy 1.18.0 and the
// levels of its BCa interval (_bca_interval), read with numpy's linear
// quantile (ADR 0023). Its cases
// give a better, a worse and an inconclusive verdict, for a name where higher
// is better and for one where lower is better, and an interval of [0, 0]. Each
// add is [test id, {name: [part, whole]}, weight].
type Add = readonly [
  string,
  Readonly<Record<string, [number, number]>>,
  number,
];
type Case = {
  readonly case: string;
  readonly name: string;
  readonly higherIsBetter: boolean;
  readonly seed: number;
  readonly nResamples: number;
  readonly baseline: readonly Add[];
  readonly change: readonly Add[];
  readonly verdict: {
    readonly name: string;
    readonly result: string;
    readonly difference: {
      readonly observed: number;
      readonly low: number;
      readonly high: number;
    };
    readonly p: number;
    readonly means: { readonly baseline: number; readonly change: number };
    readonly effectSize:
      | { readonly kind: 'standardized'; readonly value: number }
      | { readonly kind: 'constant'; readonly difference: number };
    readonly improvements: number;
    readonly regressions: number;
    readonly ties: number;
    readonly tests: number;
  };
};
const { cases }: { readonly cases: readonly Case[] } = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/paired-comparison/expected.json'),
    'utf8',
  ),
);

const experimentOf = (adds: readonly Add[]) => {
  const experiment = new Experiment();
  for (const [testId, ratios, weight] of adds) {
    const scorecard: Scorecard = {
      passed: true,
      score: 0,
      reason: '',
      ratios: new Map(
        Object.entries(ratios).map(([name, [part, whole]]) => [
          name,
          new Ratio(part, whole),
        ]),
      ),
      checks: [],
    };
    experiment.add(testId, scorecard, weight);
  }
  return experiment;
};

void test.each(cases, (fixture) =>
  test(`PairedComparison gives the verdict of NumPy and SciPy's BCa levels to the last bit: ${fixture.case}`, () => {
    const generator = defaultRng(fixture.seed);
    const paired = new PairedComparison({
      nResamples: fixture.nResamples,
      stream: () => (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
      interval: new BcaInterval({ alpha: 0.05, method: new Linear() }),
    });

    const verdict = paired.verdict(
      { id: 'baseline', experiment: experimentOf(fixture.baseline) },
      { id: 'change', experiment: experimentOf(fixture.change) },
      fixture.name,
      { higherIsBetter: fixture.higherIsBetter },
    );

    assert.ok(verdict.result !== 'untested');
    assert.deepEqual(
      {
        ...verdict,
        difference: {
          observed: verdict.difference.observed,
          low: verdict.difference.low,
          high: verdict.difference.high,
        },
      },
      fixture.verdict,
    );
  }),
);
