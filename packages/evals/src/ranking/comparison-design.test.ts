import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { ComparisonDesign } from './index.ts';

test('ComparisonDesign.from reads a many-to-one design as its baseline, then its changes, on its primary, then its secondary measures', () => {
  const design = ComparisonDesign.from({
    kind: 'many-to-one',
    baseline: 'bm25',
    changes: ['dense', 'sparse'],
    primary: 'nDCG@10',
    secondaries: ['MRR', 'R@100'],
  });

  assert.deepEqual(
    { systems: design.systems, measures: design.measures },
    {
      systems: ['bm25', 'dense', 'sparse'],
      measures: ['nDCG@10', 'MRR', 'R@100'],
    },
  );
});

test('ComparisonDesign.from reads an all-pairs design as its runs and its measures in their declared order', () => {
  const design = ComparisonDesign.from({
    kind: 'all-pairs',
    systems: ['sparse', 'bm25', 'dense'],
    measures: ['MRR', 'nDCG@10'],
  });

  assert.deepEqual(
    { systems: design.systems, measures: design.measures },
    { systems: ['sparse', 'bm25', 'dense'], measures: ['MRR', 'nDCG@10'] },
  );
});

test('ComparisonDesign.from keeps the runs as the declaration names them, such as a run at a revision', () => {
  type Run = string | { readonly system: string; readonly at: string };
  const past: Run = { system: 'bm25', at: 'v1' };

  const design = ComparisonDesign.from<Run, string>({
    kind: 'many-to-one',
    baseline: past,
    changes: ['bm25'],
    primary: 'nDCG@10',
    secondaries: [],
  });

  assert.deepEqual(design.systems, [past, 'bm25']);
  assert.equal(design.systems[0], past);
});
