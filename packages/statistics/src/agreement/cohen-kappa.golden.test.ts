import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import fixture from '../fixtures/cohen-kappa/expected.json' with { type: 'json' };
import {
  CohenKappa,
  type KappaWeights,
  LinearWeights,
  QuadraticWeights,
  Unweighted,
} from '../index.ts';

const weightings: Record<string, KappaWeights> = {
  unweighted: new Unweighted(),
  linear: new LinearWeights(),
  quadratic: new QuadraticWeights(),
};

// fixtures/cohen-kappa/expected.json holds scikit-learn 1.10.0
// cohen_kappa_score(first, second, labels=labels, weights=weights) for each
// case and weighting; cohen-kappa/generate.py makes it. null is the case
// where scikit-learn gives replace_undefined_by.
void test.each(
  fixture.cases.flatMap(
    ({
      case: name,
      labels,
      first,
      second,
      expected,
    }: {
      case: string;
      labels: readonly (number | string)[];
      first: readonly (number | string)[];
      second: readonly (number | string)[];
      expected: Record<string, number | null>;
    }) =>
      Object.entries(expected).map(([weighting, kappa]) => ({
        name,
        labels,
        first,
        second,
        weighting,
        kappa,
      })),
  ),
  ({ name, labels, first, second, weighting, kappa }) =>
    test(`CohenKappa gives cohen_kappa_score of scikit-learn with weights ${weighting} for "${name}", to the last bit`, () => {
      const weights = weightings[weighting];
      assert.ok(weights, `No weights are named ${weighting}`);
      const cohen = new CohenKappa({ labels, weights });

      const actual = cohen.of(first, second);

      assert.equal(actual, kappa ?? undefined);
    }),
);
