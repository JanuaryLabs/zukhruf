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
  BinaryPreference,
  HitRate,
  InferredAveragePrecision,
  NormalizedDcg,
  QrelsCase,
  RankedMatches,
  RankedPrecision,
  RankedRecall,
  type Ranking,
  RankingComparer,
  ReciprocalRank,
  Unjudged,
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
    { name: 'BinaryPreference', scorer: new BinaryPreference(), whole: 0 },
    {
      name: 'InferredAveragePrecision',
      scorer: new InferredAveragePrecision(),
      whole: 0,
    },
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

test('the unjudged share at k counts the documents that the qrels do not hold or grade below 0, not those of grade 0, of k, also for a list shorter than k', () => {
  const scored = ratios(
    {
      at2: new Unjudged({ k: 2 }),
      at3: new Unjudged({ k: 3 }),
      at10: new Unjudged({ k: 10 }),
    },
    ['one', 'unpooled', 'negative', 'zero', 'other'],
    { one: 1, negative: -1, zero: 0 },
  );

  assert.deepEqual(Object.fromEntries(scored), {
    at2: new Ratio(1, 2),
    at3: new Ratio(2, 3),
    at10: new Ratio(3, 10),
  });
});

test('an empty ranked list gives the unjudged share the part 0 of the whole k', () => {
  const scored = ratios({ unjudged: new Unjudged({ k: 5 }) }, [], { d1: 1 });

  assert.deepEqual(scored.get('unjudged'), new Ratio(0, 5));
});

test('bpref stays the same when documents that are not judged join the list, where average precision drops', () => {
  const qrels = { r1: 1, r2: 1, n1: 0, n2: 0, pooled: -1 };
  const scorers = { bpref: new BinaryPreference(), ap: new AveragePrecision() };

  const judged = ratios(scorers, ['r1', 'n1', 'r2', 'n2'], qrels);
  const withHoles = ratios(
    scorers,
    ['unpooled1', 'r1', 'pooled', 'n1', 'unpooled2', 'r2', 'n2'],
    qrels,
  );

  // r1 has no nonrelevant document above it (1), r2 has n1 (1 - 1/2).
  assert.deepEqual(
    { judged: Object.fromEntries(judged), withHoles: withHoles.get('bpref') },
    {
      judged: { bpref: new Ratio(1.5, 2), ap: new Ratio(1 + 2 / 3, 2) },
      withHoles: new Ratio(1.5, 2),
    },
  );
  assert.ok((withHoles.get('ap')?.value ?? 1) < (judged.get('ap')?.value ?? 0));
});

test('a judged-only measure scores the list without the documents that the qrels do not hold or grade below 0, against the relevant documents and the ideal of the whole qrels', () => {
  const scored = ratios(
    {
      precision: new Precision(new RankedMatches({ k: 2, judgedOnly: true })),
      recall: new Recall(new RankedMatches({ k: 2, judgedOnly: true })),
      ndcg: new NormalizedDcg({ k: 2, judgedOnly: true }),
      rr: new ReciprocalRank({ judgedOnly: true }),
      hit: new HitRate({ k: 1, judgedOnly: true }),
      ap: new AveragePrecision({ judgedOnly: true }),
    },
    ['unpooled', 'negative', 'zero', 'one'],
    { negative: -1, zero: 0, one: 1, missing: 2 },
  );

  assert.deepEqual(Object.fromEntries(scored), {
    precision: new Ratio(1, 2),
    recall: new Ratio(1, 2),
    // 1 / log2(3) of 2 / log2(2) + 1 / log2(3).
    ndcg: new Ratio(1 / Math.log2(3), 2 + 1 / Math.log2(3)),
    rr: new Ratio(1, 2),
    hit: new Ratio(0, 1),
    ap: new Ratio(0.5, 2),
  });
});

test('bpref caps the judged nonrelevant documents above a relevant one and those of the qrels at R, and counts only grade 0 as judged nonrelevant', () => {
  const fewNonrelevant = ratios(
    { bpref: new BinaryPreference() },
    ['n1', 'r1', 'pooled', 'r2', 'r3'],
    { r1: 1, r2: 1, r3: 1, n1: 0, pooled: -1 },
  );
  const manyNonrelevant = ratios(
    { bpref: new BinaryPreference() },
    ['n1', 'r1', 'n2', 'n3', 'r2'],
    { r1: 1, r2: 1, n1: 0, n2: 0, n3: 0 },
  );

  // R 3 and N 1: each relevant document has n1 above it, 1 - 1/1.
  // R 2 and N 3: r1 has 1 above it, 1 - 1/2; r2 has 3, 1 - min(3, 2)/2.
  // pytrec_eval on trec_eval 10.0 gives bpref 0 and 0.25.
  assert.deepEqual(
    {
      fewNonrelevant: fewNonrelevant.get('bpref'),
      manyNonrelevant: manyNonrelevant.get('bpref'),
    },
    { fewNonrelevant: new Ratio(0, 3), manyNonrelevant: new Ratio(0.5, 2) },
  );
});

test('infAP skips a document of a negative grade in its counts and adds a 0 for a document that the qrels do not hold, above each relevant one', () => {
  const scored = ratios(
    { infAP: new InferredAveragePrecision() },
    ['unpooled', 'pooled', 'r1', 'n1', 'r2'],
    { r1: 1, r2: 1, n1: 0, pooled: -1 },
  );

  // r1 at rank 3: 1/3 + 2/3 x (1 pooled of 2 above) x 0.5 (no judged
  // document above: epsilon over 2 epsilon). r2 at rank 5: 1/5 + 4/5 x
  // (3 pooled of 4 above) x (1 + epsilon) / (2 + 2 epsilon). pytrec_eval on
  // trec_eval 10.0 gives infAP 0.5.
  assert.deepEqual(scored.get('infAP'), new Ratio(1, 2));
});

// pytrec_eval 0.5.11 with relevance_level=2, trec_eval's -l 2, for the
// qrels { a: 1, b: 2, c: 3 } and the list a, b, c: a, of grade 1, is judged
// nonrelevant, so R is 2 and N is 1. nDCG reads the grade at every level.
void test.each(
  [
    {
      name: 'RR(rel=2)',
      scorer: new ReciprocalRank({ relevanceLevel: 2 }),
      value: 0.5,
    },
    {
      name: 'P(rel=2)@1',
      scorer: new Precision(new RankedMatches({ k: 1, relevanceLevel: 2 })),
      value: 0,
    },
    {
      name: 'P(rel=2)@3',
      scorer: new Precision(new RankedMatches({ k: 3, relevanceLevel: 2 })),
      value: 0.6666666666666666,
    },
    {
      name: 'R(rel=2)@1',
      scorer: new Recall(new RankedMatches({ k: 1, relevanceLevel: 2 })),
      value: 0,
    },
    {
      name: 'R(rel=2)@3',
      scorer: new Recall(new RankedMatches({ k: 3, relevanceLevel: 2 })),
      value: 1,
    },
    {
      name: 'Success(rel=2)@1',
      scorer: new HitRate({ k: 1, relevanceLevel: 2 }),
      value: 0,
    },
    {
      name: 'Success(rel=2)@3',
      scorer: new HitRate({ k: 3, relevanceLevel: 2 }),
      value: 1,
    },
    {
      name: 'AP(rel=2)',
      scorer: new AveragePrecision({ relevanceLevel: 2 }),
      value: 0.5833333333333333,
    },
    {
      name: 'Bpref(rel=2)',
      scorer: new BinaryPreference({ relevanceLevel: 2 }),
      value: 0,
    },
    {
      name: 'infAP(rel=2)',
      scorer: new InferredAveragePrecision({ relevanceLevel: 2 }),
      value: 0.5833358332833343,
    },
    {
      name: 'nDCG@3',
      scorer: new NormalizedDcg({ k: 3 }),
      value: 0.7899980042460358,
    },
  ],
  ({ name, scorer, value }) =>
    test(`${name} of the list a, b, c against the qrels { a: 1, b: 2, c: 3 } is ${value}, as pytrec_eval gives at relevance_level=2`, () => {
      const scored = ratios({ [name]: scorer }, ['a', 'b', 'c'], {
        a: 1,
        b: 2,
        c: 3,
      });

      assert.equal(scored.get(name)?.value, value);
    }),
);

test('bpref and infAP at level 2 read a judged document below the level as nonrelevant: in N, and in the judged documents above a relevant one', () => {
  const scored = ratios(
    {
      bpref: new BinaryPreference({ relevanceLevel: 2 }),
      infAP: new InferredAveragePrecision({ relevanceLevel: 2 }),
    },
    ['a', 'r1', 'b', 'r2'],
    { r1: 2, r2: 2, a: 1, b: 0 },
  );

  // R 2 and N 2 (a and b): r1 has a above it, 1 - 1/2; r2 has a and b,
  // 1 - 2/2. infAP: r1 at rank 2 has one judged nonrelevant document above
  // it, r2 at rank 4 one relevant of three judged. pytrec_eval with
  // relevance_level=2 gives bpref 0.25 and infAP 0.50000291661389.
  assert.deepEqual(
    {
      bpref: scored.get('bpref'),
      infAP: scored.get('infAP')?.value,
    },
    { bpref: new Ratio(0.5, 2), infAP: 0.50000291661389 },
  );
});

void test.each(
  [
    {
      name: 'Recall of RankedMatches',
      scorer: new Recall(new RankedMatches({ k: 3, relevanceLevel: 2 })),
      whole: 0,
    },
    {
      name: 'AveragePrecision',
      scorer: new AveragePrecision({ relevanceLevel: 2 }),
      whole: 0,
    },
    {
      name: 'ReciprocalRank',
      scorer: new ReciprocalRank({ relevanceLevel: 2 }),
      whole: 0,
    },
    {
      name: 'HitRate',
      scorer: new HitRate({ k: 3, relevanceLevel: 2 }),
      whole: 0,
    },
    {
      name: 'BinaryPreference',
      scorer: new BinaryPreference({ relevanceLevel: 2 }),
      whole: 0,
    },
    {
      name: 'InferredAveragePrecision',
      scorer: new InferredAveragePrecision({ relevanceLevel: 2 }),
      whole: 0,
    },
    {
      name: 'Precision of RankedMatches',
      scorer: new Precision(new RankedMatches({ k: 3, relevanceLevel: 2 })),
      whole: 3,
    },
  ],
  ({ name, scorer, whole }) =>
    test(`a query whose best grade is 1 gives ${name} at level 2 the part 0 of the whole ${whole}`, () => {
      const scored = ratios({ [name]: scorer }, ['a', 'b', 'c'], {
        a: 1,
        b: 0,
        c: 1,
      });

      assert.deepEqual(scored.get(name), new Ratio(0, whole));
    }),
);

test('a query whose best grade is 1 keeps its nDCG, which reads the grade and no level', () => {
  const scored = ratios(
    { ndcg: new NormalizedDcg({ k: 3 }) },
    ['a', 'b', 'c'],
    {
      a: 1,
      b: 0,
      c: 1,
    },
  );

  // 1 / log2(2) + 1 / log2(4) of 1 / log2(2) + 1 / log2(3); pytrec_eval
  // gives ndcg_cut_3 0.9197207891481876 at relevance_level 1 and 2.
  assert.equal(scored.get('ndcg')?.value, 0.9197207891481876);
});

test('a judged-only measure removes the documents that the qrels do not hold or grade below 0 anywhere in the list, then cuts the condensed list at k', () => {
  const scored = ratios(
    {
      precision: new Precision(new RankedMatches({ k: 3, judgedOnly: true })),
      recall: new Recall(new RankedMatches({ k: 3, judgedOnly: true })),
      ndcg: new NormalizedDcg({ k: 3, judgedOnly: true }),
      hit: new HitRate({ k: 1, judgedOnly: true }),
      rr: new ReciprocalRank({ judgedOnly: true }),
      ap: new AveragePrecision({ judgedOnly: true }),
    },
    ['unpooled1', 'one', 'negative', 'zero', 'unpooled2', 'two'],
    { one: 1, negative: -1, zero: 0, two: 2 },
  );

  // The condensed list is one, zero, two; pytrec_eval with
  // judged_docs_only_flag on trec_eval 10.0 gives the same values.
  assert.deepEqual(Object.fromEntries(scored), {
    precision: new Ratio(2, 3),
    recall: new Ratio(2, 2),
    // 1 / log2(2) + 2 / log2(4) of 2 / log2(2) + 1 / log2(3).
    ndcg: new Ratio(2, 2 + 1 / Math.log2(3)),
    hit: new Ratio(1, 1),
    rr: new Ratio(1, 1),
    // one at rank 1 (1/1) and two at rank 3 (2/3).
    ap: new Ratio(1 + 2 / 3, 2),
  });
});

test('the measures of incomplete qrels take no judgedOnly, and the unjudged share needs its k: such a measure does not compile', () => {
  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  const illegal = [
    // @ts-expect-error The unjudged share of a condensed list is always 0.
    () => new Unjudged({ k: 10, judgedOnly: true }),
    // @ts-expect-error The unjudged share has cutoffs only, as trec_eval's unj.
    () => new Unjudged({}),
    // @ts-expect-error bpref skips the unjudged documents already.
    () => new BinaryPreference({ judgedOnly: true }),
    // @ts-expect-error infAP reads the documents that a condensed list drops.
    () => new InferredAveragePrecision({ judgedOnly: true }),
  ];

  assert.equal(illegal.length, 4);
});

test('nDCG and the unjudged share take no relevance level: such a measure does not compile', () => {
  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  const illegal = [
    // @ts-expect-error nDCG's gain is the grade, at every level.
    () => new NormalizedDcg({ k: 10, relevanceLevel: 2 }),
    // @ts-expect-error The unjudged share reads whether a grade is judged.
    () => new Unjudged({ k: 10, relevanceLevel: 2 }),
  ];

  assert.equal(illegal.length, 2);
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
  { name: 'Unjudged', make: (k: number) => new Unjudged({ k }) },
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
    assert.equal(typeof make(1), 'object');
  }),
);

const levelClasses = [
  {
    name: 'RankedMatches',
    make: (relevanceLevel: number) =>
      new RankedMatches({ k: 10, relevanceLevel }),
  },
  {
    name: 'AveragePrecision',
    make: (relevanceLevel: number) => new AveragePrecision({ relevanceLevel }),
  },
  {
    name: 'ReciprocalRank',
    make: (relevanceLevel: number) => new ReciprocalRank({ relevanceLevel }),
  },
  {
    name: 'HitRate',
    make: (relevanceLevel: number) => new HitRate({ k: 10, relevanceLevel }),
  },
  {
    name: 'BinaryPreference',
    make: (relevanceLevel: number) => new BinaryPreference({ relevanceLevel }),
  },
  {
    name: 'InferredAveragePrecision',
    make: (relevanceLevel: number) =>
      new InferredAveragePrecision({ relevanceLevel }),
  },
];

void test.each(
  levelClasses.flatMap((levelClass) =>
    [0, -1, 1.5, Number.NaN, Infinity].map((level) => ({
      ...levelClass,
      level,
    })),
  ),
  ({ name, make, level }) =>
    test(`${name} refuses the relevance level ${level}, below 1 or not a whole number, with a RangeError`, () => {
      assert.throws(() => make(level), RangeError);
    }),
);

void test.each(levelClasses, ({ name, make }) =>
  test(`${name} takes the relevance level 1`, () => {
    assert.equal(typeof make(1), 'object');
  }),
);

void test.each(
  [
    {
      name: 'Unjudged',
      scorer: new Unjudged({ k: 10 }),
      higherIsBetter: false,
    },
    {
      name: 'Unjudged in SampleAveraged',
      scorer: new SampleAveraged(new Unjudged({ k: 10 }), { whenEmpty: 0 }),
      higherIsBetter: false,
    },
    {
      name: 'NormalizedDcg',
      scorer: new NormalizedDcg({ k: 10 }),
      higherIsBetter: true,
    },
    {
      name: 'AveragePrecision',
      scorer: new AveragePrecision(),
      higherIsBetter: true,
    },
    {
      name: 'ReciprocalRank',
      scorer: new ReciprocalRank(),
      higherIsBetter: true,
    },
    { name: 'HitRate', scorer: new HitRate({ k: 10 }), higherIsBetter: true },
    {
      name: 'BinaryPreference',
      scorer: new BinaryPreference(),
      higherIsBetter: true,
    },
    {
      name: 'InferredAveragePrecision',
      scorer: new InferredAveragePrecision(),
      higherIsBetter: true,
    },
    {
      name: 'Precision of RankedMatches',
      scorer: new Precision(new RankedMatches({ k: 10 })),
      higherIsBetter: true,
    },
    {
      name: 'Recall of RankedMatches',
      scorer: new Recall(new RankedMatches({ k: 10 })),
      higherIsBetter: true,
    },
  ],
  ({ name, scorer, higherIsBetter }) =>
    test(`${name} declares higherIsBetter ${String(higherIsBetter)}`, () => {
      assert.equal(scorer.higherIsBetter, higherIsBetter);
    }),
);

test('RankedPrecision and RankedRecall score as Precision and Recall over RankedMatches with the same k, relevance level and judged-only flag', () => {
  const options = { k: 3, relevanceLevel: 2, judgedOnly: true } as const;
  const scored = ratios(
    {
      'P(rel=2,judged_only=True)@3': new RankedPrecision(options),
      'R(rel=2,judged_only=True)@3': new RankedRecall(options),
      precision: new Precision(new RankedMatches(options)),
      recall: new Recall(new RankedMatches(options)),
    },
    ['one', 'uno', 'negative', 'unpooled', 'two'],
    { one: 1, uno: 1, negative: -1, zero: 0, two: 2 },
  );

  // The condensed list is one, uno, two, and only two is relevant at level 2:
  // 1 of k = 3, and 1 of the 1 relevant document of the qrels. Without the
  // level, one and uno count too (3 of 3, and 3 of 3); without the flag, the
  // first 3 ranks, one, uno and negative, hold no document of grade 2 (0 of
  // 3, and 0 of 1); without both, one and uno (2 of 3, and 2 of 3).
  assert.deepEqual(Object.fromEntries(scored), {
    'P(rel=2,judged_only=True)@3': new Ratio(1, 3),
    'R(rel=2,judged_only=True)@3': new Ratio(1, 1),
    precision: new Ratio(1, 3),
    recall: new Ratio(1, 1),
  });
});
