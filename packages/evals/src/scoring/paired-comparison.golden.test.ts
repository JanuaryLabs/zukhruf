import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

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
const add = z.tuple([
  z.string(),
  z.record(z.string(), z.tuple([z.number(), z.number()])),
  z.number(),
]);
type Add = z.infer<typeof add>;
const { cases } = z
  .strictObject({
    generator: z.string(),
    cases: z.array(
      z.strictObject({
        case: z.string(),
        name: z.string(),
        higherIsBetter: z.boolean(),
        seed: z.number(),
        nResamples: z.number(),
        baseline: z.array(add),
        change: z.array(add),
        verdict: z.strictObject({
          name: z.string(),
          result: z.string(),
          difference: z.strictObject({
            observed: z.number(),
            low: z.number(),
            high: z.number(),
          }),
          p: z.number(),
          smallestP: z.number(),
          resamples: z.number(),
          nResamples: z.number(),
          means: z.strictObject({ baseline: z.number(), change: z.number() }),
          effectSize: z.discriminatedUnion('kind', [
            z.strictObject({
              kind: z.literal('standardized'),
              value: z.number(),
            }),
            z.strictObject({
              kind: z.literal('constant'),
              difference: z.number(),
            }),
          ]),
          improvements: z.number(),
          regressions: z.number(),
          ties: z.number(),
          tests: z.number(),
        }),
      }),
    ),
  })
  .parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures/paired-comparison/expected.json'),
        'utf8',
      ),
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

    assert.ok('difference' in verdict);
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
