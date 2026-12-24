import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { SearchSpace } from '../space.ts';
import fixture from './fixtures/expected.json' with { type: 'json' };
import { type Estimate, mainEffects } from './index.ts';

// fixtures/expected.json holds statsmodels 0.15.0's sum-coded formula fit of an unbalanced, replicated
// run of a 3-level and a 2-level factor, and t_test of each level's effect; fixtures/generate.py makes
// it. ml-matrix's QR and LAPACK's differ in the order of their sums, so the values agree to a relative
// 1e-9, not to the last bit.
const close = (actual: number, expected: number) =>
  Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected));

type Expected = (typeof fixture)['mean'];

const matches = (
  actual: Estimate,
  expected: Expected,
  level: keyof Expected['intervals'],
) => {
  const [low, high] = expected.intervals[level];
  return (
    low !== undefined &&
    high !== undefined &&
    close(actual.estimate, expected.estimate) &&
    close(actual.standardError, expected.standardError) &&
    close(actual.interval.low, low) &&
    close(actual.interval.high, high)
  );
};

void test.each(['0.95', '0.9'] as const, (level) =>
  test(`mainEffects gives the mean and each level's effect, the reference level's included, as statsmodels' sum-coded fit at the level ${level}`, () => {
    const space = new SearchSpace({
      retriever: [
        { value: 'bm25', source: 'test' },
        { value: 'dense', source: 'test' },
        { value: 'hybrid', source: 'test' },
      ],
      depth: [
        { value: 10, source: 'test' },
        { value: 40, source: 'test' },
      ],
    });
    const responses = fixture.runs.map(({ retriever, depth, value }) => {
      const values = { retriever, depth };
      assert.ok(space.contains(values));
      return { configuration: space.configuration(values), value };
    });

    const [result] = mainEffects(space, responses, { level: Number(level) });

    assert.ok(result);
    assert.equal(result.residualDf, fixture.residualDf);
    assert.ok(
      matches(result.mean, fixture.mean, level),
      `mean ${JSON.stringify(result.mean)}`,
    );
    assert.deepEqual(
      result.factors.map(({ name, levels }) => ({
        name,
        levels: levels.map(({ value }) => value),
      })),
      fixture.factors.map(({ name, levels }) => ({
        name,
        levels: levels.map(({ value }) => value),
      })),
    );
    const effects = result.factors.flatMap(({ levels }) =>
      levels.map(({ effect }) => effect),
    );
    const expected = fixture.factors.flatMap(({ name, levels }) =>
      levels.map(({ value, effect }) => ({ name, value, effect })),
    );
    for (const [at, { name, value, effect }] of expected.entries()) {
      const actual = effects[at];
      assert.ok(actual);
      assert.ok(
        matches(actual, effect, level),
        `${name}=${value}: ${JSON.stringify(actual)} != ${JSON.stringify(effect)}`,
      );
    }
  }),
);
