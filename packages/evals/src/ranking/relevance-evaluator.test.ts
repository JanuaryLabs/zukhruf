import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  MemoryCorpus,
  NormalizedDcg,
  RankedPrecision,
  RankedRecall,
  ReciprocalRank,
  RelevanceEvaluator,
  TestCollection,
  TrecQrels,
  TrecRes,
  TrecRun,
} from './index.ts';

const collection = (qrels: string, ignoreIdenticalIds: boolean) => {
  const judged = new TrecQrels().parse(qrels);
  const documents = new Set(
    [...judged.queries].flatMap((query) => [
      ...judged.case(query).expected.keys(),
    ]),
  );
  return new TestCollection({
    corpus: new MemoryCorpus(
      new Map([...documents].map((id) => [id, { title: undefined, text: id }])),
    ),
    queries: new Map([...judged.queries].map((query) => [query, query])),
    qrels: judged,
    ignoreIdenticalIds,
  });
};

const measures = () => [
  new NormalizedDcg({ k: 3 }),
  new ReciprocalRank(),
  new RankedPrecision({ k: 2 }),
];

test("evaluate gives each judged query's value of each measure and their mean, as pytrec_eval 0.5.11 gives them", () => {
  const evaluator = new RelevanceEvaluator(
    collection('q1 0 a 2\nq1 0 b 0\nq1 0 c 1\nq2 0 d 1\n', false),
    measures(),
  );

  const evaluation = evaluator.evaluate(
    new TrecRun().parse(
      'q1 Q0 b 1 3 bm25\nq1 Q0 a 2 2 bm25\nq1 Q0 c 3 1 bm25\nq2 Q0 e 1 2 bm25\nq2 Q0 d 2 1 bm25\n',
      { name: 'bm25' },
    ),
  );

  assert.deepEqual(evaluation, {
    run: 'bm25',
    scores: new Map([
      [
        'nDCG@3',
        new Map([
          ['q1', 0.66967181649423],
          ['q2', 0.6309297535714575],
        ]),
      ],
      [
        'RR',
        new Map([
          ['q1', 0.5],
          ['q2', 0.5],
        ]),
      ],
      [
        'P@2',
        new Map([
          ['q1', 0.5],
          ['q2', 0.5],
        ]),
      ],
    ]),
    meanScores: new Map([
      ['nDCG@3', 0.6503007850328437],
      ['RR', 0.5],
      ['P@2', 0.5],
    ]),
  });
});

test("evaluate on qrels alone gives each judged query's value of each measure and their mean, as pytrec_eval 0.5.11 gives them from its qrels", () => {
  const evaluator = new RelevanceEvaluator(
    new TrecQrels().parse('q1 0 a 2\nq1 0 b 0\nq1 0 c 1\nq2 0 d 1\n'),
    measures(),
  );

  const evaluation = evaluator.evaluate(
    new TrecRun().parse(
      'q1 Q0 b 1 3 bm25\nq1 Q0 a 2 2 bm25\nq1 Q0 c 3 1 bm25\nq2 Q0 e 1 2 bm25\nq2 Q0 d 2 1 bm25\n',
      { name: 'bm25' },
    ),
  );

  assert.deepEqual(
    evaluation.meanScores,
    new Map([
      ['nDCG@3', 0.6503007850328437],
      ['RR', 0.5],
      ['P@2', 0.5],
    ]),
  );
});

test("evaluate on qrels alone keeps each query's own document at its rank and scores a judged query that the run lacks 0, as pytrec_eval does", () => {
  const evaluator = new RelevanceEvaluator(
    new TrecQrels().parse('q1 0 a 1\nq1 0 q2 1\nq2 0 b 1\nq3 0 c 1\n'),
    [new ReciprocalRank()],
  );

  const evaluation = evaluator.evaluate(
    new TrecRun().parse(
      'q1 Q0 q1 1 3 bm25\nq1 Q0 a 2 2 bm25\nq2 Q0 q2 1 2 bm25\nq2 Q0 b 2 1 bm25\n',
      { name: 'bm25' },
    ),
  );

  assert.deepEqual(
    evaluation.scores.get('RR'),
    new Map([
      ['q1', 0.5],
      ['q2', 0.5],
      ['q3', 0],
    ]),
  );
});

test('evaluate scores a judged query that the run lacks 0, and counts it in the mean', () => {
  const evaluator = new RelevanceEvaluator(
    collection('q1 0 a 2\nq1 0 b 0\nq1 0 c 1\nq2 0 d 1\nq3 0 f 1\n', false),
    measures(),
  );

  const evaluation = evaluator.evaluate(
    new TrecRun().parse(
      'q1 Q0 b 1 3 bm25\nq1 Q0 a 2 2 bm25\nq1 Q0 c 3 1 bm25\nq2 Q0 e 1 2 bm25\nq2 Q0 d 2 1 bm25\n',
      { name: 'bm25' },
    ),
  );

  assert.deepEqual(
    evaluation.scores.get('RR'),
    new Map([
      ['q1', 0.5],
      ['q2', 0.5],
      ['q3', 0],
    ]),
  );
  assert.equal(evaluation.meanScores.get('nDCG@3'), 0.4335338566885625);
  assert.equal(evaluation.meanScores.get('P@2'), 1 / 3);
});

void test.each(
  [
    {
      flag: true,
      effect:
        "drops each query's own document, so the next one moves up a rank, as BEIR's ignore_identical_ids does",
      mrr: [
        ['q1', 1],
        ['q2', 1],
      ],
    },
    {
      flag: false,
      effect: "keeps each query's own document at its rank",
      mrr: [
        ['q1', 0.5],
        ['q2', 0.5],
      ],
    },
  ] as const,
  ({ flag, effect, mrr }) =>
    test(`evaluate on a collection with ignoreIdenticalIds ${String(flag)} ${effect}`, () => {
      const evaluator = new RelevanceEvaluator(
        collection('q1 0 a 1\nq1 0 q2 1\nq2 0 b 1\n', flag),
        [new ReciprocalRank()],
      );

      const evaluation = evaluator.evaluate(
        new TrecRun().parse(
          'q1 Q0 q1 1 3 bm25\nq1 Q0 a 2 2 bm25\nq1 Q0 x 3 1 bm25\nq2 Q0 q2 1 2 bm25\nq2 Q0 b 2 1 bm25\n',
          { name: 'bm25' },
        ),
      );

      assert.deepEqual(evaluation.scores.get('RR'), new Map(mrr));
    }),
);

test('evaluate scores a measure of a judged query with no relevant document 0, as trec_eval does', () => {
  const evaluator = new RelevanceEvaluator(
    collection('q1 0 a 1\nq2 0 b 0\n', false),
    [new RankedRecall({ k: 10 })],
  );

  const evaluation = evaluator.evaluate(
    new TrecRun().parse('q1 Q0 a 1 1 bm25\nq2 Q0 b 1 1 bm25\n', {
      name: 'bm25',
    }),
  );

  assert.deepEqual(
    evaluation.scores.get('R@10'),
    new Map([
      ['q1', 1],
      ['q2', 0],
    ]),
  );
  assert.equal(evaluation.meanScores.get('R@10'), 0.5);
});

test("evaluate on a collection with ignoreIdenticalIds scores a run whose every document is its query's own 0 on each judged query, as pytrec_eval scores a query with no result", () => {
  const evaluator = new RelevanceEvaluator(
    collection('q1 0 a 1\nq1 0 q2 1\nq2 0 b 1\n', true),
    measures(),
  );

  const evaluation = evaluator.evaluate(
    new TrecRun().parse('q1 Q0 q1 1 1 self\nq2 Q0 q2 1 1 self\n', {
      name: 'self',
    }),
  );

  assert.deepEqual(evaluation, {
    run: 'self',
    scores: new Map(
      ['nDCG@3', 'RR', 'P@2'].map((name) => [
        name,
        new Map([
          ['q1', 0],
          ['q2', 0],
        ]),
      ]),
    ),
    meanScores: new Map([
      ['nDCG@3', 0],
      ['RR', 0],
      ['P@2', 0],
    ]),
  });
});

test('evaluate scores a run that answered no query 0 on each judged query, as pytrec_eval scores an empty run', () => {
  const evaluator = new RelevanceEvaluator(
    collection('q1 0 a 1\nq2 0 b 1\n', false),
    measures(),
  );

  const evaluation = evaluator.evaluate(
    new TrecRun().parse('', { name: 'trigram' }),
  );

  assert.deepEqual(evaluation, {
    run: 'trigram',
    scores: new Map(
      ['nDCG@3', 'RR', 'P@2'].map((name) => [
        name,
        new Map([
          ['q1', 0],
          ['q2', 0],
        ]),
      ]),
    ),
    meanScores: new Map([
      ['nDCG@3', 0],
      ['RR', 0],
      ['P@2', 0],
    ]),
  });
});

test("the mean of evaluate is CPython's sum over the queries, and the all line of TrecRes is trec_eval's plain sum, which can differ in the last bit", () => {
  const relevant = ['r1', 'r2', 'r3'];
  const evaluator = new RelevanceEvaluator(
    collection(
      ['q1', 'q2', 'q3']
        .flatMap((query) => relevant.map((id) => `${query} 0 ${id} 1\n`))
        .join(''),
      false,
    ),
    [new RankedPrecision({ k: 10 })],
  );
  const lines = (query: string, hits: number) =>
    relevant
      .slice(0, hits)
      .map((id, rank) => `${query} Q0 ${id} ${rank + 1} ${10 - rank} run\n`)
      .join('');

  const evaluation = evaluator.evaluate(
    new TrecRun().parse(lines('q1', 1) + lines('q2', 2) + lines('q3', 3), {
      name: 'run',
    }),
  );

  assert.equal(evaluation.meanScores.get('P@10'), 0.19999999999999998);
  assert.match(
    new TrecRes().stringify(evaluation),
    /^P@10\tall\t0\.20000000000000004$/m,
  );
});

test('a list that names one measure twice is refused with the name it repeats', () => {
  const twice = () =>
    new RelevanceEvaluator(collection('q1 0 a 1\n', false), [
      new NormalizedDcg({ k: 10 }),
      new ReciprocalRank(),
      new NormalizedDcg({ k: 10, judgedOnly: false }),
    ]);

  assert.throws(twice, {
    name: 'RangeError',
    message: 'A list of measures names each measure once; named again: nDCG@10',
  });
});
