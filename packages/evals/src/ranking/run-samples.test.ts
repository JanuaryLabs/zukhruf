import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Recall, RunLog, ScorerSet } from '../index.ts';
import {
  RankedMatches,
  RankingComparer,
  RunSamples,
  TrecQrels,
  TrecRun,
} from './index.ts';

const qrels = () =>
  new TrecQrels().parse('q2 0 a 1\nq1 0 b 1\nq1 0 c 0\nq3 0 d 1\n');
const run = () =>
  new TrecRun().parse(
    'q1 Q0 c 1 2 bm25\nq1 Q0 b 2 1 bm25\nq3 Q0 d 1 1 bm25\nq9 Q0 a 1 1 bm25\n',
    { name: 'bm25' },
  );
const scorer = () =>
  new ScorerSet(
    { 'R@1': new Recall(new RankedMatches({ k: 1 })) },
    { comparer: new RankingComparer() },
  );

test("RunSamples gives one answered sample of epoch 0 for each query of the qrels that the run holds, in the qrels' order, with the run's ranking, the query's case, its scorecard and no call", () => {
  const judged = qrels();
  const ranked = run();

  const samples = [
    ...new RunSamples(ranked, {
      qrels: judged,
      scorer: scorer(),
      queries: 'intersection',
    }),
  ];

  assert.deepEqual(
    samples.map((sample) => ({
      test: sample.test,
      epoch: sample.epoch,
      outcome: sample.outcome,
      answer: sample.answer,
      metadata: sample.metadata,
      case: sample.case,
      recall: sample.scorecard.ratios.get('R@1')?.value,
      call: 'call' in sample,
    })),
    [
      {
        test: 'q1',
        epoch: 0,
        outcome: 'answered',
        answer: ranked.ranked('q1'),
        metadata: {},
        case: judged.case('q1'),
        recall: 0,
        call: false,
      },
      {
        test: 'q3',
        epoch: 0,
        outcome: 'answered',
        answer: ranked.ranked('q3'),
        metadata: {},
        case: judged.case('q3'),
        recall: 1,
        call: false,
      },
    ],
  );
});

test("RunSamples with the query set 'complete' gives a query of the qrels that the run lacks the empty answer, and RunLog builds the experiment of the run", () => {
  const samples = new RunSamples(run(), {
    qrels: qrels(),
    scorer: scorer(),
    queries: 'complete',
  });

  const log = new RunLog(
    { id: 'bm25', label: 'bm25', createdAt: new Date(0) },
    samples,
  );

  assert.deepEqual(
    log.samples.map(({ test, answer }) => [test, answer?.length]),
    [
      ['q2', 0],
      ['q1', 2],
      ['q3', 1],
    ],
  );
  assert.equal(log.experiment().total('R@1').value, 1 / 3);
});
