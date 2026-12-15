import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import fixture from '../fixtures/graphical-bonferroni/expected.json' with { type: 'json' };
import { GraphicalBonferroni } from '../index.ts';

// fixtures/graphical-bonferroni/expected.json holds the adjusted p-values of
// graph_test_shortcut of R's graphicalMCP 0.3.1, capped at 1, and its rejected
// hypotheses at the case's alpha, and the local levels that simConfint of
// gMCP 0.8-17 takes from its final graph, for each case;
// graphical-bonferroni/generate.R makes it. The cases are the published examples of graphicalMCP and gMCP, the
// example graphs of graphicalMCP, the Holm graphs of 2 to 5 hypotheses, the
// graphs of @zukhruf/evals, adjusted p-values a few ulps above alpha and
// decimal ties of R's round(x, 10), ties, weights of 0, and seeded random
// graphs.
void test.each(
  fixture.cases,
  ({ case: name, weights, transitions, p, adjusted }) =>
    test(`GraphicalBonferroni adjusts the p-values of "${name}" as graph_test_shortcut of graphicalMCP, to the last bit`, () => {
      const graph = new GraphicalBonferroni({ weights, transitions });

      const actual = graph.adjust(p);

      assert.deepEqual(actual, adjusted);
    }),
);

void test.each(
  fixture.cases,
  ({ case: name, weights, transitions, p, adjusted, alpha, rejected }) =>
    test(`GraphicalBonferroni rejects the hypotheses of "${name}" at alpha ${alpha} as graph_test_shortcut of graphicalMCP`, () => {
      const graph = new GraphicalBonferroni({ weights, transitions });

      const actual = graph.test(p, { alpha });

      assert.deepEqual(
        { adjusted: actual.adjusted, rejected: actual.rejected },
        { adjusted, rejected },
      );
    }),
);

void test.each(
  fixture.cases,
  ({ case: name, weights, transitions, p, alpha, levels }) =>
    test(`GraphicalBonferroni gives the local levels of "${name}" at alpha ${alpha} as simConfint of gMCP takes them, to the last bit`, () => {
      const graph = new GraphicalBonferroni({ weights, transitions });

      const actual = graph.test(p, { alpha });

      assert.deepEqual(actual.levels, levels);
    }),
);
