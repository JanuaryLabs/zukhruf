import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  CohenKappa,
  type KappaWeights,
  LinearWeights,
  Unweighted,
} from '../index.ts';

void test.each([[], [1]], (labels) =>
  test(`CohenKappa refuses ${labels.length} labels, which can never give a value`, () => {
    assert.throws(() => new CohenKappa({ labels, weights: new Unweighted() }), {
      name: 'RangeError',
      message: `Cohen's kappa needs at least two labels, not ${labels.length}`,
    });
  }),
);

test('CohenKappa refuses a label that comes twice, as the weights read the index of each label', () => {
  assert.throws(
    () => new CohenKappa({ labels: [0, 1, 1], weights: new LinearWeights() }),
    {
      name: 'RangeError',
      message: 'Each label comes once, so 3 labels are not 2 labels',
    },
  );
});

test('CohenKappa refuses two raters who give another number of labels', () => {
  const cohen = new CohenKappa({ labels: [0, 1], weights: new Unweighted() });

  assert.throws(() => cohen.of([0, 1, 1], [0, 1]), {
    name: 'RangeError',
    message:
      'The two raters label the same items, so they give as many labels, not 3 and 2',
  });
});

test('CohenKappa refuses no pairs, as scikit-learn raises when no label is in y1', () => {
  const cohen = new CohenKappa({ labels: [0, 1], weights: new Unweighted() });

  assert.throws(() => cohen.of([], []), {
    name: 'RangeError',
    message: "Cohen's kappa needs at least one pair of labels",
  });
});

void test.each(
  [
    { first: [0, 4, 1], second: [0, 1, 1], rater: 'first', label: 4, item: 1 },
    { first: [0, 1, 1], second: [0, 1, 7], rater: 'second', label: 7, item: 2 },
  ],
  ({ first, second, rater, label, item }) =>
    test(`CohenKappa refuses a label of the ${rater} rater that is not one of the labels, where scikit-learn leaves the pair out`, () => {
      const cohen = new CohenKappa({
        labels: [0, 1],
        weights: new Unweighted(),
      });

      assert.throws(() => cohen.of(first, second), {
        name: 'RangeError',
        message: `The ${rater} rater gives ${label} to item ${item}, which is not one of the labels`,
      });
    }),
);

test('CohenKappa reads the weights of a caller at the index of each label', () => {
  // Grades 0 and 1 are "not relevant" and 2 and 3 "relevant": a disagreement
  // across that line weighs 1, and one inside it weighs nothing.
  const acrossTheLine: KappaWeights = {
    weight: (row, column) => (row < 2 === column < 2 ? 0 : 1),
  };
  const graded = new CohenKappa({
    labels: [0, 1, 2, 3],
    weights: acrossTheLine,
  });
  const binary = new CohenKappa({
    labels: [false, true],
    weights: new Unweighted(),
  });
  const first = [0, 1, 2, 3, 3, 1, 0, 2];
  const second = [1, 0, 3, 1, 2, 2, 0, 3];

  const actual = graded.of(first, second);

  assert.equal(
    actual,
    binary.of(
      first.map((grade) => grade >= 2),
      second.map((grade) => grade >= 2),
    ),
  );
});
