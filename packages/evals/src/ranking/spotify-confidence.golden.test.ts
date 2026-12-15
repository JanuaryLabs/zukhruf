import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import { type RunScores, decideRuns } from './index.ts';

// fixtures/spotify-confidence/expected.json holds guardrails as Spotify's
// confidence 4.1.0 tests them, with non_inferiority_margins=(margin,
// preference): generate.py makes it. confidence's test is a two-sample
// z-test and this package's a paired bootstrap, so the bound differs; the
// margin's convention does not: the threshold on change − baseline is
// −margin × the baseline's mean when an increase is preferred and +margin ×
// that mean when a decrease is, the test is one-sided at 1 − 0.05 on the
// side of the preferred direction, and a change far within or far beyond the
// margin gets the same outcome.
type Case = {
  readonly case: string;
  readonly preference: 'increase' | 'decrease';
  readonly margin: number;
  readonly baseline: readonly number[];
  readonly change: readonly number[];
  readonly confidence: {
    readonly null_hypothesis: number;
    readonly bound: 'ci_lower' | 'ci_upper';
    readonly value: number;
    readonly alpha: number;
    readonly is_significant: boolean;
  };
};
const { cases }: { readonly cases: readonly Case[] } = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/spotify-confidence/expected.json'),
    'utf8',
  ),
);

const runScores = (run: string, values: readonly number[]): RunScores => ({
  run,
  scores: new Map([
    ['guarded', new Map(values.map((value, at) => [`q${at + 1}`, value]))],
  ]),
});

void test.each(cases, (fixture) =>
  test(`A guardrail reads its relative margin as Spotify's confidence 4.1.0 does: ${fixture.case}`, () => {
    const result = decideRuns(
      {
        name: 'confidence',
        evaluation: 'golden',
        baseline: 'baseline',
        change: 'change',
        rule: {
          success: [],
          guardrails: [
            { measure: 'guarded', margin: { relative: fixture.margin } },
          ],
          secondaries: [],
        },
        test: { resamples: 2000, seed: 8014 },
      },
      [
        runScores('baseline', fixture.baseline),
        runScores('change', fixture.change),
      ],
      [{ name: 'guarded', higherIsBetter: fixture.preference === 'increase' }],
    );

    const [guardrail] = result.measures;
    assert.ok(guardrail?.role === 'guardrail');
    assert.ok(guardrail.status !== 'untested');
    const { nonInferiority } = guardrail;
    assert.deepEqual(
      {
        threshold: nonInferiority.threshold,
        bound: nonInferiority.low === undefined ? 'ci_upper' : 'ci_lower',
        level: nonInferiority.level,
        safe: guardrail.status === 'safe',
      },
      {
        threshold: fixture.confidence.null_hypothesis,
        bound: fixture.confidence.bound,
        // confidence computes alpha as 1 − 0.95 = 0.050000000000000044.
        level: 1 - 0.05,
        safe: fixture.confidence.is_significant,
      },
    );
    assert.equal(fixture.confidence.alpha, 1 - 0.95);
  }),
);
