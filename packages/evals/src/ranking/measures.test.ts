import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  Precision,
  Ratio,
  Recall,
  SampleAveraged,
  type Scorer,
  ScorerSet,
  Totals,
} from '../index.ts';
import {
  AveragePrecision,
  HitRate,
  NormalizedDcg,
  QrelsCase,
  RankedMatches,
  type Ranking,
  RankingComparer,
  ReciprocalRank,
} from './index.ts';

// The ratio of each scorer for one ranked list against its qrels, through a
// scorer set, as a runner scores one query.
function ratios(
  scorers: Readonly<Record<string, Scorer<Ranking>>>,
  answer: unknown,
  qrels: Readonly<Record<string, number>>,
): ReadonlyMap<string, Ratio> {
  return new ScorerSet(scorers, { comparer: new RankingComparer() }).score(
    answer,
    new QrelsCase({ expected: new Map(Object.entries(qrels)), weight: 1 }),
  ).ratios;
}

void test.each(
  [
    { name: 'NormalizedDcg', scorer: new NormalizedDcg({ k: 10 }), whole: 0 },
    {
      name: 'Recall of RankedMatches',
      scorer: new Recall(new RankedMatches({ k: 10 })),
      whole: 0,
    },
    { name: 'AveragePrecision', scorer: new AveragePrecision(), whole: 0 },
    { name: 'ReciprocalRank', scorer: new ReciprocalRank(), whole: 0 },
    { name: 'HitRate', scorer: new HitRate({ k: 10 }), whole: 0 },
    {
      name: 'Precision of RankedMatches',
      scorer: new Precision(new RankedMatches({ k: 10 })),
      whole: 10,
    },
  ],
  ({ name, scorer, whole }) =>
    test(`a query with no relevant document in its qrels gives ${name} the part 0 of the whole ${whole}`, () => {
      const scored = ratios({ [name]: scorer }, ['d1', 'd2', 'd3'], {
        d1: 0,
        d2: -1,
      });

      assert.deepEqual(scored.get(name), new Ratio(0, whole));
    }),
);

void test.each(
  [
    { whenEmpty: 0, mean: 0.25 },
    { whenEmpty: 1, mean: 0.75 },
  ],
  ({ whenEmpty, mean }) =>
    test(`with whenEmpty ${whenEmpty}, a query with no relevant document scores ${whenEmpty} and counts in the mean of the run`, () => {
      const scorer = new ScorerSet(
        {
          nDCG: new SampleAveraged(new NormalizedDcg({ k: 10 }), {
            whenEmpty,
          }),
        },
        { comparer: new RankingComparer() },
      );
      const totals = new Totals();

      // d3 at rank 3 scores 1 / log2(4) = 0.5; the other query is empty.
      for (const qrels of [{ d3: 1 }, { d1: 0 }])
        totals.add(
          scorer.score(
            ['d1', 'd2', 'd3'],
            new QrelsCase({
              expected: new Map(Object.entries(qrels)),
              weight: 1,
            }),
          ),
          1,
        );

      assert.equal(totals.get('nDCG').value, mean);
    }),
);

test('a query whose relevant documents are all beyond k gives each measure the part 0 and keeps its whole', () => {
  const scored = ratios(
    {
      rr: new ReciprocalRank({ k: 2 }),
      hit: new HitRate({ k: 2 }),
      recall: new Recall(new RankedMatches({ k: 2 })),
      ap: new AveragePrecision({ k: 2 }),
      ndcg: new NormalizedDcg({ k: 2 }),
    },
    ['d1', 'd2', 'd3', 'd4'],
    { d3: 1, d4: 2 },
  );

  assert.deepEqual(Object.fromEntries(scored), {
    rr: new Ratio(0, 1),
    hit: new Ratio(0, 1),
    recall: new Ratio(0, 2),
    ap: new Ratio(0, 2),
    // The ideal of the first 2 ranks: 2 / log2(2) + 1 / log2(3).
    ndcg: new Ratio(0, 2.6309297535714578),
  });
});

test('precision at k of a list shorter than k divides by k, as nonrelevant documents fill the list', () => {
  const scored = ratios(
    { precision: new Precision(new RankedMatches({ k: 5 })) },
    ['d1', 'd2'],
    { d1: 1, d2: 1 },
  );

  assert.deepEqual(scored.get('precision'), new Ratio(2, 5));
});

test('grade 0, a negative grade and an unjudged document are not relevant and gain nothing, but take their rank; a grade gains itself, discounted by log2(rank + 1)', () => {
  const scored = ratios(
    {
      precision: new Precision(new RankedMatches({ k: 5 })),
      recall: new Recall(new RankedMatches({ k: 5 })),
      ap: new AveragePrecision(),
      ndcg: new NormalizedDcg({ k: 5 }),
    },
    ['zero', 'negative', 'unjudged', 'one', 'three'],
    { zero: 0, negative: -1, one: 1, three: 3 },
  );

  assert.deepEqual(Object.fromEntries(scored), {
    precision: new Ratio(2, 5),
    recall: new Ratio(2, 2),
    // one at rank 4 (1/4) and three at rank 5 (2/5).
    ap: new Ratio(0.65, 2),
    // 1 / log2(5) + 3 / log2(6) of 3 / log2(2) + 1 / log2(3).
    ndcg: new Ratio(1.591234979777018, 3.6309297535714578),
  });
});

test('the hit rate at k is 1 when the first relevant document is at rank k and 0 when it is at rank k + 1; grade 0, a negative grade and an unjudged document are no hit', () => {
  const scored = ratios(
    { at2: new HitRate({ k: 2 }), at3: new HitRate({ k: 3 }) },
    ['zero', 'negative', 'one', 'unjudged'],
    { zero: 0, negative: -1, one: 1 },
  );

  assert.deepEqual(Object.fromEntries(scored), {
    at2: new Ratio(0, 1),
    at3: new Ratio(1, 1),
  });
});

test("nDCG's ideal ranks the grades of the qrels, also of documents that the list does not hold, cut at k, and a k beyond the list reads the whole list", () => {
  const scored = ratios(
    { at1: new NormalizedDcg({ k: 1 }), at10: new NormalizedDcg({ k: 10 }) },
    ['a', 'unjudged'],
    { a: 1, b: 2, c: 3 },
  );

  assert.deepEqual(Object.fromEntries(scored), {
    at1: new Ratio(1, 3),
    // 3 / log2(2) + 2 / log2(3) + 1 / log2(4).
    at10: new Ratio(1, 4.7618595071429155),
  });
});

test('average precision and the reciprocal rank with no k read the whole list, as trec_eval map and recip_rank do', () => {
  const ids = Array.from({ length: 1200 }, (_, index) => `d${index + 1}`);

  const scored = ratios(
    {
      ap: new AveragePrecision(),
      ap1000: new AveragePrecision({ k: 1000 }),
      rr: new ReciprocalRank(),
      rr1000: new ReciprocalRank({ k: 1000 }),
    },
    ids,
    { d1100: 1 },
  );

  assert.deepEqual(Object.fromEntries(scored), {
    ap: new Ratio(1 / 1100, 1),
    ap1000: new Ratio(0, 1),
    rr: new Ratio(1, 1100),
    rr1000: new Ratio(0, 1),
  });
});

const cutoffClasses = [
  { name: 'RankedMatches', make: (k: number) => new RankedMatches({ k }) },
  { name: 'NormalizedDcg', make: (k: number) => new NormalizedDcg({ k }) },
  {
    name: 'AveragePrecision',
    make: (k: number) => new AveragePrecision({ k }),
  },
  { name: 'ReciprocalRank', make: (k: number) => new ReciprocalRank({ k }) },
  { name: 'HitRate', make: (k: number) => new HitRate({ k }) },
];

void test.each(
  cutoffClasses.flatMap((cutoffClass) =>
    [0, -1, 1.5, Number.NaN, Infinity].map((k) => ({ ...cutoffClass, k })),
  ),
  ({ name, make, k }) =>
    test(`${name} refuses the k ${k}, below 1 or not a whole number, with a RangeError`, () => {
      assert.throws(() => make(k), RangeError);
    }),
);

void test.each(cutoffClasses, ({ name, make }) =>
  test(`${name} takes the k 1`, () => {
    assert.doesNotThrow(() => make(1));
  }),
);
