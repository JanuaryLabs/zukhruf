import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Ratio, RunLog } from '../index.ts';
import { Run, RunScorecards } from './index.ts';

test("runScorecards.experiment gives each measure's total as its mean over the queries, each query weighing the same", () => {
  const experiment = new RunScorecards({
    run: 'bm25',
    scores: new Map([
      [
        'nDCG@10',
        new Map([
          ['q1', 0.2],
          ['q2', 0.5],
          ['q3', 0.8],
        ]),
      ],
      [
        'MRR',
        new Map([
          ['q1', 1],
          ['q2', 0],
          ['q3', 0.5],
        ]),
      ],
    ]),
  }).experiment();

  assert.deepEqual(experiment.total('nDCG@10').ratio, new Ratio(1.5, 3));
  assert.deepEqual(experiment.total('MRR').ratio, new Ratio(1.5, 3));
});

test("runScorecards.samples gives one answered sample for each query of the scores, in the order the measures first give it, with each measure a Ratio(value, 1), weight 1, and the query's ranking in the run or an empty one", () => {
  const run = new Run(
    new Map([
      [
        'q2',
        [
          { id: 'd1', score: 1 },
          { id: 'd2', score: 3 },
        ],
      ],
      ['q9', [{ id: 'd3', score: 1 }]],
    ]),
    { name: 'bm25' },
  );

  const samples = new RunScorecards({
    run: 'bm25',
    scores: new Map([
      ['nDCG@10', new Map([['q2', 0.5]])],
      [
        'MRR',
        new Map([
          ['q1', 0],
          ['q2', 1],
        ]),
      ],
    ]),
  }).samples(run);
  const mrr = new RunLog(
    { id: 'bm25', label: 'bm25', createdAt: new Date(0) },
    samples,
  )
    .experiment()
    .total('MRR').ratio;

  assert.deepEqual(samples, [
    {
      test: 'q2',
      epoch: 0,
      case: { weight: 1 },
      scorecard: {
        ratios: new Map([
          ['nDCG@10', new Ratio(0.5, 1)],
          ['MRR', new Ratio(1, 1)],
        ]),
      },
      metadata: {},
      outcome: 'answered',
      answer: [
        { id: 'd2', score: 3 },
        { id: 'd1', score: 1 },
      ],
    },
    {
      test: 'q1',
      epoch: 0,
      case: { weight: 1 },
      scorecard: { ratios: new Map([['MRR', new Ratio(0, 1)]]) },
      metadata: {},
      outcome: 'answered',
      answer: [],
    },
  ]);
  assert.deepEqual(mrr, new Ratio(1, 2));
});

test('runScorecards.samples refuses a run of another name with a TypeError', () => {
  const scorecards = new RunScorecards({
    run: 'bm25',
    scores: new Map([['MRR', new Map([['q1', 1]])]]),
  });
  const run = new Run(new Map([['q1', [{ id: 'd1', score: 1 }]]]), {
    name: 'dense',
  });

  assert.throws(
    () => scorecards.samples(run),
    (error) =>
      error instanceof TypeError &&
      error.message ===
        'The scorecards and the run of the samples are of one run; the scorecards are of bm25 and the run is dense',
  );
});
