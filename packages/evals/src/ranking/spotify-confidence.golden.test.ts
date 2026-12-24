import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import expected from './fixtures/spotify-confidence/expected.json' with { type: 'json' };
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
const { cases } = expected;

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
    assert.equal(guardrail?.role, 'guardrail');
    assert.ok('nonInferiority' in guardrail);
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
