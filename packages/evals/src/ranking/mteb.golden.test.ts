import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { test } from '@zukhruf/parameterized-test';

import {
  Precision,
  Recall,
  SampleAveraged,
  type Scorecard,
  type Scorer,
  ScorerSet,
  Totals,
  nauc,
} from '../index.ts';
import { pairs } from '../testing/pairs.ts';
import {
  AveragePrecision,
  HitRate,
  NormalizedDcg,
  QrelsCase,
  RankedMatches,
  type Ranking,
  RankingComparer,
  ReciprocalRank,
  confidenceScores,
} from './index.ts';

// fixtures/mteb/expected.json holds what MTEB 2.26.28 gave for the cases of
// fixtures/mteb/cases.json, through its own functions: the qrels of the
// queries it kept, the run it handed pytrec_eval (after skip_first_result and
// top_ranked), the pytrec_eval measures of each query, their means before
// MTEB rounds them to 5 decimals, and MTEB's score dict with its nAUC keys;
// and MTEB's nauc and confidence_scores of the 80 random lists of
// fixtures/mteb/nauc-cases.json. generate.py makes it. A Python dict is a
// list of [key, value] pairs, so its order survives, and a float that JSON
// cannot hold is its repr, a string.
type Pairs<Value> = readonly (readonly [string, Value])[];
const goldenCase = z.strictObject({
  name: z.string(),
  qrels: pairs(pairs(z.number())),
  k: z.array(z.number()),
  run: pairs(pairs(z.number())),
  queries: pairs(pairs(z.number())),
  means: pairs(z.number()),
  scores: pairs(z.union([z.number(), z.string()])),
});
type Golden = z.infer<typeof goldenCase>;

const { cases, nauc: naucCases } = z
  .strictObject({
    generator: z.string(),
    cases: z.array(goldenCase),
    nauc: z.array(
      z.strictObject({
        confidence: z.array(z.number()),
        metrics: z.array(z.number()),
        nauc: z.union([z.number(), z.string()]),
        confidence_scores: pairs(z.number()),
      }),
    ),
  })
  .parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures/mteb/expected.json'),
        'utf8',
      ),
    ),
  );

// MTEB takes ndcg, map, recall, precision and hit rate from the released
// wheel of pytrec_eval 0.5.11, which ranks by the score as a C float, as
// trec_eval 9.0.8 does; ./ranking ranks by the double, as trec_eval 10.0 does
// (ranking ADR 0002). Two scores that are one float32 rank apart in ./ranking
// as in the case that holds them apart.
const COLLISION = 'two scores that are one float32 and two doubles';
const APART = 'the scores of the float32 collision apart';

// The scorers of a case under pytrec_eval's measure names, and MTEB's MRR@k
// under its score key, each the mean over the queries: a query with no
// relevant document scores 0.
function scorer(k: readonly number[]): ScorerSet<QrelsCase, Ranking> {
  const mean = (inner: Scorer<Ranking>) =>
    new SampleAveraged(inner, { whenEmpty: 0 });
  return new ScorerSet(
    Object.fromEntries(
      k.flatMap((cutoff) => [
        [`ndcg_cut_${cutoff}`, mean(new NormalizedDcg({ k: cutoff }))],
        [`map_cut_${cutoff}`, mean(new AveragePrecision({ k: cutoff }))],
        [
          `recall_${cutoff}`,
          mean(new Recall(new RankedMatches({ k: cutoff }))),
        ],
        [`P_${cutoff}`, mean(new Precision(new RankedMatches({ k: cutoff })))],
        [`success_${cutoff}`, mean(new HitRate({ k: cutoff }))],
        [`mrr_at_${cutoff}`, mean(new ReciprocalRank({ k: cutoff }))],
      ]),
    ),
    { comparer: new RankingComparer() },
  );
}

// ./ranking's scorecard of each query of the run, in the order of the run.
function scorecards(golden: Golden): Map<string, Scorecard> {
  const scorers = scorer(golden.k);
  const qrels = new Map(golden.qrels);
  return new Map(
    golden.run.map(([query, documents]) => {
      const scorecard = scorers.score(
        documents.map(([id, score]) => ({ id, score })),
        new QrelsCase({ expected: new Map(qrels.get(query)), weight: 1 }),
      );
      return [query, scorecard];
    }),
  );
}

// The pytrec_eval measures of each query that pytrec_eval evaluated.
function measures(
  golden: Golden,
  ranking: ReadonlyMap<string, Scorecard>,
): Pairs<Record<string, number>> {
  return golden.queries.map(([query, values]) => [
    query,
    Object.fromEntries(
      values.map(([name]) => [
        name,
        ranking.get(query)?.ratios.get(name)?.value ?? Number.NaN,
      ]),
    ),
  ]);
}

// The mean of each measure over the scorecards, in their order.
function means(
  scorecards: readonly Scorecard[],
  names: readonly string[],
): Record<string, number> {
  const totals = new Totals();
  for (const scorecard of scorecards) totals.add(scorecard, 1);
  return Object.fromEntries(
    names.map((name) => [name, totals.get(name).value]),
  );
}

function mrr(golden: Golden): Record<string, number> {
  return Object.fromEntries(
    golden.scores
      .filter(([key]) => key.startsWith('mrr_at_'))
      .map(([key, value]) => [key, Number(value)]),
  );
}

function expected(queries: Golden['queries']): Pairs<Record<string, number>> {
  return queries.map(([query, values]) => [query, Object.fromEntries(values)]);
}

function float(value: number | string): number {
  if (typeof value === 'number') return value;
  if (value === 'nan') return Number.NaN;
  throw new TypeError(`Not a float of the fixture: ${value}`);
}

// MTEB's nAUC keys of a case (evaluate_abstention of calculate_retrieval_scores):
// the confidence scores of each query of the run from its scores in the order
// of the run, against ndcg, map, recall and precision at each k of each query
// pytrec_eval evaluated, and against MRR@k of each query of the run.
function naucs(
  golden: Golden,
  ranking: ReadonlyMap<string, Scorecard>,
): Record<string, number> {
  const confidences = golden.run.map(([, documents]) =>
    confidenceScores(documents.map(([, score]) => score)),
  );
  const value = (scorecard: Scorecard | undefined, name: string) =>
    scorecard?.ratios.get(name)?.value ?? Number.NaN;
  const metrics = new Map<string, number[]>();
  for (const [key, measure] of [
    ['ndcg', 'ndcg_cut'],
    ['map', 'map_cut'],
    ['recall', 'recall'],
    ['precision', 'P'],
  ] as const)
    for (const k of golden.k)
      metrics.set(
        `${key}_at_${k}`,
        golden.queries.map(([query]) =>
          value(ranking.get(query), `${measure}_${k}`),
        ),
      );
  for (const k of golden.k)
    metrics.set(
      `mrr_at_${k}`,
      [...ranking.values()].map((scorecard) => value(scorecard, `mrr_at_${k}`)),
    );
  return Object.fromEntries(
    [...metrics].flatMap(([key, values]) =>
      (['max', 'std', 'diff1'] as const).map((measure) => [
        `nauc_${key}_${measure}`,
        nauc(
          confidences.map((confidence) => confidence[measure]),
          values,
        ),
      ]),
    ),
  );
}

function find(name: string): Golden {
  const golden = cases.find((candidate) => candidate.name === name);
  if (golden === undefined) throw new Error(`No case "${name}"`);
  return golden;
}

test('the fixture holds the 10 cases and the 80 nAUC cases of the generator, each case with the queries pytrec_eval evaluated', () => {
  assert.deepEqual(
    {
      cases: cases.length,
      withoutQueries: cases.filter(({ queries }) => queries.length === 0)
        .length,
      naucCases: naucCases.length,
    },
    { cases: 10, withoutQueries: 0, naucCases: 80 },
  );
});

void test.each(
  cases.filter(({ name }) => name !== COLLISION),
  (golden) =>
    test(`${golden.name}: each pytrec_eval measure of each query, its mean over the queries, MTEB's MRR@k and each nAUC equal MTEB's, bit for bit`, () => {
      const ranking = scorecards(golden);
      const evaluated = golden.queries.flatMap(
        ([query]) => ranking.get(query) ?? [],
      );

      assert.deepEqual(measures(golden, ranking), expected(golden.queries));
      assert.deepEqual(
        means(
          evaluated,
          golden.means.map(([name]) => name),
        ),
        Object.fromEntries(golden.means),
      );
      assert.deepEqual(
        means([...ranking.values()], Object.keys(mrr(golden))),
        mrr(golden),
      );
      assert.deepEqual(
        naucs(golden, ranking),
        Object.fromEntries(
          golden.scores
            .filter(([key]) => key.startsWith('nauc_'))
            .map(([key, value]) => [key, float(value)]),
        ),
      );
    }),
);

test("two scores that are one float32 rank by the double in ./ranking, as MTEB's own MRR@k ranks them, and by the float in MTEB's pytrec_eval measures (ranking ADR 0002)", () => {
  const collision = find(COLLISION);
  const apart = find(APART);
  const ranking = scorecards(collision);

  assert.deepEqual(measures(collision, ranking), expected(apart.queries));
  assert.notDeepEqual(
    measures(collision, ranking),
    expected(collision.queries),
  );
  assert.deepEqual(
    means([...ranking.values()], Object.keys(mrr(collision))),
    mrr(collision),
  );
});

void test.each(naucCases, (golden, index) =>
  test(`nAUC case ${index}: nauc of its confidences and metrics, and the confidence scores of its metrics, equal MTEB's, bit for bit`, () => {
    assert.deepEqual(
      {
        nauc: nauc(golden.confidence, golden.metrics),
        confidenceScores: confidenceScores(golden.metrics),
      },
      {
        nauc: float(golden.nauc),
        confidenceScores: Object.fromEntries(golden.confidence_scores),
      },
    );
  }),
);
