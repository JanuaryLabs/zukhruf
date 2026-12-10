import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import holmFixture from '../fixtures/holm/expected.json' with { type: 'json' };
import { GraphicalBonferroni, Holm } from '../index.ts';

const holmGraph = (n: number) => ({
  weights: Array.from({ length: n }, () => 1 / n),
  transitions: Array.from({ length: n }, (_, from) =>
    Array.from({ length: n }, (_, to) => (from === to ? 0 : 1 / (n - 1))),
  ),
});

void test.each(
  [
    {
      when: 'no weights',
      act: () => new GraphicalBonferroni({ weights: [], transitions: [] }),
      message: 'A graph needs at least one hypothesis',
    },
    {
      when: 'fewer rows of transitions than weights',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.25, 0.25, 0.25, 0.25],
          transitions: [
            [0, 0, 0, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
          ],
        }),
      message: 'A graph of 4 weights needs 4 rows of transitions, not 3',
    },
    {
      when: 'a row of another length',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.25, 0.25, 0.25, 0.25],
          transitions: [
            [0, 0, 0, 0],
            [0, 0, 0],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
          ],
        }),
      message: 'Row 2 of the transitions has 3 values, not 4',
    },
    {
      when: 'a weight above 1',
      act: () =>
        new GraphicalBonferroni({
          weights: [1.5, 0],
          transitions: [
            [0, 0],
            [0, 0],
          ],
        }),
      message: 'A weight is from 0 to 1, not 1.5 (hypothesis 1)',
    },
    {
      when: 'a weight below 0',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.5, -0.5],
          transitions: [
            [0, 0],
            [0, 0],
          ],
        }),
      message: 'A weight is from 0 to 1, not -0.5 (hypothesis 2)',
    },
    {
      when: 'a weight that is NaN',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.5, Number.NaN],
          transitions: [
            [0, 0],
            [0, 0],
          ],
        }),
      message: 'A weight is from 0 to 1, not NaN (hypothesis 2)',
    },
    {
      when: 'weights that sum to more than 1',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.5, 0.75],
          transitions: [
            [0, 0],
            [0, 0],
          ],
        }),
      message: 'The weights of a graph sum to at most 1, not 1.25',
    },
    {
      when: 'a transition below 0',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.5, 0.5, 0],
          transitions: [
            [0, 0, 0],
            [0, 0, -0.5],
            [0, 0, 0],
          ],
        }),
      message:
        'A transition is from 0 to 1, not -0.5 (from hypothesis 2 to hypothesis 3)',
    },
    {
      when: 'a transition above 1',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.5, 0.5],
          transitions: [
            [0, 2],
            [0, 0],
          ],
        }),
      message:
        'A transition is from 0 to 1, not 2 (from hypothesis 1 to hypothesis 2)',
    },
    {
      when: 'a transition that is NaN',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.5, 0.5],
          transitions: [
            [0, 0],
            [Number.NaN, 0],
          ],
        }),
      message:
        'A transition is from 0 to 1, not NaN (from hypothesis 2 to hypothesis 1)',
    },
    {
      when: 'a hypothesis that passes weight to itself',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.5, 0.5],
          transitions: [
            [0, 0.5],
            [0, 0.5],
          ],
        }),
      message:
        'A hypothesis passes no weight to itself, not 0.5 (hypothesis 2)',
    },
    {
      when: 'a row that sums to more than 1',
      act: () =>
        new GraphicalBonferroni({
          weights: [0.5, 0.5, 0],
          transitions: [
            [0, 0, 0],
            [0, 0, 0],
            [0.5, 0.75, 0],
          ],
        }),
      message: 'The transitions from hypothesis 3 sum to at most 1, not 1.25',
    },
    {
      when: 'adjust gets another number of p-values',
      act: () =>
        new GraphicalBonferroni(holmGraph(4)).adjust([0.01, 0.02, 0.03]),
      message: 'A graph of 4 hypotheses adjusts 4 p-values, not 3',
    },
    {
      when: 'adjust gets a p-value above 1',
      act: () => new GraphicalBonferroni(holmGraph(2)).adjust([0.5, 1.2]),
      message: 'A p-value is from 0 to 1, not 1.2 (hypothesis 2)',
    },
    {
      when: 'adjust gets a p-value below 0',
      act: () => new GraphicalBonferroni(holmGraph(2)).adjust([-0.1, 0.5]),
      message: 'A p-value is from 0 to 1, not -0.1 (hypothesis 1)',
    },
    {
      when: 'adjust gets a p-value that is NaN',
      act: () =>
        new GraphicalBonferroni(holmGraph(2)).adjust([0.5, Number.NaN]),
      message: 'A p-value is from 0 to 1, not NaN (hypothesis 2)',
    },
    {
      when: 'test gets an alpha above 1',
      act: () =>
        new GraphicalBonferroni(holmGraph(2)).test([0.01, 0.02], {
          alpha: 1.5,
        }),
      message: 'Alpha is from 0 to 1, not 1.5',
    },
    {
      when: 'test gets an alpha below 0',
      act: () =>
        new GraphicalBonferroni(holmGraph(2)).test([0.01, 0.02], {
          alpha: -0.05,
        }),
      message: 'Alpha is from 0 to 1, not -0.05',
    },
    {
      when: 'test gets an alpha that is NaN',
      act: () =>
        new GraphicalBonferroni(holmGraph(2)).test([0.01, 0.02], {
          alpha: Number.NaN,
        }),
      message: 'Alpha is from 0 to 1, not NaN',
    },
    {
      when: 'test gets a p-value above 1 and an alpha above 1, as graphicalMCP checks the p-values first',
      act: () =>
        new GraphicalBonferroni(holmGraph(2)).test([0.01, 1.2], {
          alpha: 1.5,
        }),
      message: 'A p-value is from 0 to 1, not 1.2 (hypothesis 2)',
    },
  ],
  ({ when, act, message }) =>
    test(`GraphicalBonferroni throws a RangeError for ${when}`, () => {
      assert.throws(act, { name: 'RangeError', message });
    }),
);

// graph_create of graphicalMCP 0.3.1 takes a value that R's all.equal finds
// equal to 0 or 1, with the tolerance 2^-26 (about 1.49e-8). The Holm graph of
// 10 holds rows of nine transitions of 1/9, which sum to 1.0000000000000002.
void test.each(
  [
    { when: 'the Holm graph of 10', graph: holmGraph(10) },
    {
      when: 'a weight of 1 + 1e-8 and one of -1e-8',
      graph: {
        weights: [1 + 1e-8, -1e-8],
        transitions: [
          [0, 0],
          [0, 0],
        ],
      },
    },
    {
      when: 'weights that sum to 1 + 1e-8',
      graph: {
        weights: [0.5, 0.5 + 1e-8],
        transitions: [
          [0, 0],
          [0, 0],
        ],
      },
    },
    {
      when: 'a transition of 1 + 1e-8, a row that sums to 1 + 1e-8 and a diagonal of 1e-8',
      graph: {
        weights: [0.5, 0.5, 0],
        transitions: [
          [0, 1 + 1e-8, 0],
          [0.5, 1e-8, 0.5],
          [0, 0, 0],
        ],
      },
    },
  ],
  ({ when, graph }) =>
    test(`GraphicalBonferroni takes ${when}, as graph_create does`, () => {
      const adjusted = new GraphicalBonferroni(graph).adjust(
        graph.weights.map(() => 0.01),
      );

      assert.equal(adjusted.length, graph.weights.length);
    }),
);

void test.each(
  [
    {
      when: 'a weight of 1 + 2e-8',
      graph: {
        weights: [1 + 2e-8, 0],
        transitions: [
          [0, 0],
          [0, 0],
        ],
      },
      message: `A weight is from 0 to 1, not ${1 + 2e-8} (hypothesis 1)`,
    },
    {
      when: 'weights that sum to 1 + 2e-8',
      graph: {
        weights: [0.5, 0.5 + 2e-8],
        transitions: [
          [0, 0],
          [0, 0],
        ],
      },
      message: `The weights of a graph sum to at most 1, not ${0.5 + (0.5 + 2e-8)}`,
    },
    {
      when: 'a diagonal of 2e-8',
      graph: {
        weights: [0.5, 0.5],
        transitions: [
          [2e-8, 0],
          [0, 0],
        ],
      },
      message:
        'A hypothesis passes no weight to itself, not 2e-8 (hypothesis 1)',
    },
    {
      when: 'a row that sums to 1 + 2e-8',
      graph: {
        weights: [0.5, 0.5, 0],
        transitions: [
          [0, 0.5, 0.5 + 2e-8],
          [0, 0, 0],
          [0, 0, 0],
        ],
      },
      message: `The transitions from hypothesis 1 sum to at most 1, not ${0.5 + (0.5 + 2e-8)}`,
    },
  ],
  ({ when, graph, message }) =>
    test(`GraphicalBonferroni refuses ${when}, beyond the tolerance of graph_create`, () => {
      assert.throws(() => new GraphicalBonferroni(graph), {
        name: 'RangeError',
        message,
      });
    }),
);

// The Holm graph computes p / (1/n) and updated weights, where Holm computes
// p * (n - k + 1), so the last bits can differ. The bound is relative: at most
// 4 machine epsilons (2^-52) of Holm's value. A probe of 20,000 random
// families of 2 to 8 p-values found at most 3.43 epsilons, and of the fixture
// 3.0 ("equal values"). In ulps that is up to 6, because a value just below a
// power of 2, such as 0.49999999999999967 for 0.5, has ulps half as wide as
// epsilon times the value. The decisions do not differ.
void test.each(holmFixture.cases, ({ case: name, p }) =>
  test(`the Holm graph gives the decisions of Holm for "${name}", and values within 4 epsilons of Holm`, () => {
    const holm = new Holm().adjust(p);

    const graph = new GraphicalBonferroni(holmGraph(p.length)).adjust(p);

    for (const [index, value] of graph.entries()) {
      const expected = holm[index] ?? Number.NaN;
      assert.ok(
        Math.abs(value - expected) <= 4 * Number.EPSILON * expected,
        `${value} and ${expected} differ by more than 4 epsilons`,
      );
      for (const alpha of [0.01, 0.025, 0.05, 0.1])
        assert.equal(value <= alpha, expected <= alpha);
    }
  }),
);

test('GraphicalBonferroni keeps a copy of the graph, so a later change to the arrays changes no adjusted p-value', () => {
  const weights = [0.5, 0.5, 0, 0];
  const transitions = [
    [0, 0.5, 0.5, 0],
    [0.5, 0, 0, 0.5],
    [0, 1, 0, 0],
    [1, 0, 0, 0],
  ];
  const graph = new GraphicalBonferroni({ weights, transitions });

  weights[2] = 0.5;
  weights[0] = 0;
  transitions[0] = [0, 0, 0, 0];
  (transitions[1] ?? [])[3] = 0;
  const adjusted = graph.adjust([0.018, 0.01, 0.105, 0.006]);

  assert.deepEqual(
    adjusted,
    [0.023999999999999997, 0.02, 0.105, 0.023999999999999997],
  );
});

// graphicalMCP 0.3.1 throws for this graph ("Calculation of adjusted p-values
// stops when all remaining hypotheses have 0 hypothesis weights and 0
// p-values", tests/testthat/test-graph_test_shortcut.R), and gMCP 0.8-17
// gives H3 the adjusted p-value 0. A hypothesis that holds no alpha cannot be
// rejected, so it gets 1 (ADR 0004).
test('a hypothesis with weight 0 and p-value 0 that never gets weight has the adjusted p-value 1', () => {
  const graph = new GraphicalBonferroni({
    weights: [0.5, 0.5, 0],
    transitions: [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ],
  });

  const adjusted = graph.adjust([1, 0, 0]);

  assert.deepEqual(adjusted, [1, 0, 1]);
});

// Algorithm 1 of Bretz et al. (2009) at one alpha: reject any hypothesis that
// holds p <= w * alpha, written p / w <= alpha as the adjusted p-value is,
// update the graph, and repeat. gMCP 0.8-17 runit.adjPValues.R checks that
// it rejects exactly the hypotheses whose adjusted p-value is at most alpha.
function algorithm1(
  weights: readonly number[],
  transitions: readonly (readonly number[])[],
  p: readonly number[],
  alpha: number,
): boolean[] {
  let w = [...weights];
  let g = transitions.map((row) => [...row]);
  const rejected = p.map(() => false);
  for (;;) {
    const j = p.findIndex(
      (value, index) =>
        !rejected[index] &&
        (w[index] ?? 0) > 0 &&
        value / (w[index] ?? 0) <= alpha,
    );
    if (j === -1) return rejected;
    rejected[j] = true;
    const out = g[j] ?? [];
    w = w.map((weight, l) =>
      l === j ? 0 : weight + (w[j] ?? 0) * (out[l] ?? 0),
    );
    g = g.map((row, l) =>
      row.map((value, m) => {
        const denominator = 1 - (row[j] ?? 0) * (out[l] ?? 0);
        return l === m || l === j || m === j || denominator <= 0
          ? 0
          : (value + (row[j] ?? 0) * (out[m] ?? 0)) / denominator;
      }),
    );
  }
}

void test.each(
  [
    {
      graph: 'BonferroniHolm(3)',
      ...holmGraph(3),
      p: [0.01, 0.02, 0.05],
    },
    {
      graph: 'parallelGatekeeping()',
      weights: [0.5, 0.5, 0, 0],
      transitions: [
        [0, 0, 0.5, 0.5],
        [0, 0, 0.5, 0.5],
        [0, 0, 0, 1],
        [0, 0, 1, 0],
      ],
      p: [0.01, 0.01, 0.03, 0.04],
    },
  ],
  ({ graph, weights, transitions, p }) =>
    test(`at each alpha, Algorithm 1 on gMCP's ${graph} rejects exactly the hypotheses whose adjusted p-value is at most alpha`, () => {
      const adjusted = new GraphicalBonferroni({ weights, transitions }).adjust(
        p,
      );

      const sorted = adjusted.toSorted((a, b) => a - b);
      const alphas = [
        ...sorted,
        ...sorted
          .slice(1)
          .map((value, index) => ((sorted[index] ?? 0) + value) / 2),
        0.025,
        0.05,
      ];
      for (const alpha of alphas)
        assert.deepEqual(
          algorithm1(weights, transitions, p, alpha),
          adjusted.map((value) => value <= alpha),
          `alpha ${alpha}`,
        );
    }),
);
