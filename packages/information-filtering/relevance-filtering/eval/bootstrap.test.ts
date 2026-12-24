import assert from 'node:assert/strict';
import { test } from 'node:test';

import { articleWeights, topicBootstrap } from './bootstrap.ts';

// The values come from round-2 evaluate.py topic_boot with numpy 2.3.4.
test('the topic bootstrap gives the interval of the research code for the same differences and seed', () => {
  const differences = [0.1, -0.05, 0.2, 0.03, 0, 0.12, -0.2, 0.07, 0.15, 0.01];

  const interval = topicBootstrap(differences, 31957);

  assert.deepEqual(Object.assign({}, interval), {
    observed: 0.043000000000000003,
    low: -0.026000000000000006,
    high: 0.10402499999999987,
  });
});

test('each replicate of the article bootstrap draws as many articles of each stratum as the stratum holds', () => {
  const relevantToAny = [true, false, false, true, false, false, false];

  const weights = articleWeights(relevantToAny, 31958);

  assert.equal(weights.length, 2000);
  const drawn = weights.map((row) =>
    [true, false].map((inStratum) =>
      row.reduce(
        (sum, weight, index) =>
          relevantToAny[index] === inStratum ? sum + weight : sum,
        0,
      ),
    ),
  );
  assert.deepEqual(
    drawn,
    weights.map(() => [2, 5]),
  );
});
