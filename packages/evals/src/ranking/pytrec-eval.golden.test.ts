import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { test } from '@zukhruf/parameterized-test';

import {
  Precision,
  Recall,
  SampleAveraged,
  type Scorer,
  ScorerSet,
  Totals,
} from '../index.ts';
import { pairs } from '../testing/pairs.ts';
import {
  AveragePrecision,
  BinaryPreference,
  HitRate,
  InferredAveragePrecision,
  NormalizedDcg,
  QrelsCase,
  RankedMatches,
  type Ranking,
  RankingComparer,
  ReciprocalRank,
  Unjudged,
} from './index.ts';

// fixtures/pytrec-eval/expected.json holds what pytrec_eval 0.5.11, built
// against trec_eval 10.0, gave for the 44 cases of fixtures/pytrec-eval/
// cases.json: the measures of each query, each of the first group also
// under "<name> (-J)" from trec_eval's -J, the first group, bpref and infAP
// under "<name> (-l 2)" from trec_eval's -l 2, the first group under
// "<name> (-l 2 -J)" from both, and the mean of each measure as MTEB and BEIR
// take it (CPython's sum over the queries, divided by their
// count).
// generate.py makes it. A Python dict is a list of [key, value] pairs, so its
// order survives.
const { cases } = z
  .strictObject({
    generator: z.string(),
    cases: z.array(
      z.strictObject({
        qrels: pairs(pairs(z.number())),
        run: pairs(pairs(z.number())),
        k: z.array(z.number()),
        queries: pairs(z.record(z.string(), z.number())),
        means: z.record(z.string(), z.number()),
      }),
    ),
  })
  .parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures/pytrec-eval/expected.json'),
        'utf8',
      ),
    ),
  );

// The scorers of a case under pytrec_eval's measure names, each the mean
// over the queries as trec_eval takes it: a query with no relevant document
// scores 0. The measures that take judgedOnly come again judged-only under
// "<name> (-J)", and the binary measures at relevance level 2 under
// "<name> (-l 2)" and "<name> (-l 2 -J)". nDCG takes no level: under
// "(-l 2)", it is the same NormalizedDcg, as trec_eval's nDCG reads the grade.
function scorers(k: readonly number[]): Record<string, Scorer<Ranking>> {
  const mean = (scorer: Scorer<Ranking>) =>
    new SampleAveraged(scorer, { whenEmpty: 0 });
  const measures = (
    judgedOnly: boolean,
    relevanceLevel: number,
    suffix: string,
  ) => ({
    ...Object.fromEntries(
      k.flatMap((cutoff) => [
        [
          `ndcg_cut_${cutoff}${suffix}`,
          mean(new NormalizedDcg({ k: cutoff, judgedOnly })),
        ],
        [
          `recall_${cutoff}${suffix}`,
          mean(
            new Recall(
              new RankedMatches({ k: cutoff, judgedOnly, relevanceLevel }),
            ),
          ),
        ],
        [
          `P_${cutoff}${suffix}`,
          mean(
            new Precision(
              new RankedMatches({ k: cutoff, judgedOnly, relevanceLevel }),
            ),
          ),
        ],
        [
          `map_cut_${cutoff}${suffix}`,
          mean(new AveragePrecision({ k: cutoff, judgedOnly, relevanceLevel })),
        ],
        [
          `success_${cutoff}${suffix}`,
          mean(new HitRate({ k: cutoff, judgedOnly, relevanceLevel })),
        ],
      ]),
    ),
    [`map${suffix}`]: mean(
      new AveragePrecision({ judgedOnly, relevanceLevel }),
    ),
    [`recip_rank${suffix}`]: mean(
      new ReciprocalRank({ judgedOnly, relevanceLevel }),
    ),
  });
  return {
    ...measures(false, 1, ''),
    ...Object.fromEntries(
      k.map((cutoff) => [`unj_${cutoff}`, mean(new Unjudged({ k: cutoff }))]),
    ),
    bpref: mean(new BinaryPreference()),
    infAP: mean(new InferredAveragePrecision()),
    ...measures(true, 1, ' (-J)'),
    ...measures(false, 2, ' (-l 2)'),
    'bpref (-l 2)': mean(new BinaryPreference({ relevanceLevel: 2 })),
    'infAP (-l 2)': mean(new InferredAveragePrecision({ relevanceLevel: 2 })),
    ...measures(true, 2, ' (-l 2 -J)'),
  };
}

// A run query that is not in the qrels is not in queries: pytrec_eval's
// RelevanceEvaluator.evaluate skips each query that its qrels do not hold,
// as trec_eval does, and generate.py keeps the queries it evaluates.
test('the fixture holds the 44 cases of the generator, each with the queries pytrec_eval evaluated', () => {
  assert.deepEqual(
    {
      cases: cases.length,
      withoutQueries: cases.filter(({ queries }) => queries.length === 0)
        .length,
    },
    { cases: 44, withoutQueries: 0 },
  );
});

void test.each(cases, (golden, index) =>
  test(`case ${index} (cutoffs ${golden.k.join(', ')}): each measure of each query and its mean over the queries equal pytrec_eval's, bit for bit`, () => {
    const scorer = new ScorerSet(scorers(golden.k), {
      comparer: new RankingComparer(),
    });
    const qrels = new Map(golden.qrels);
    const runs = new Map(golden.run);
    const totals = new Totals();

    const queries = golden.queries.map(([query]) => {
      const scorecard = scorer.score(
        (runs.get(query) ?? []).map(([id, score]) => ({ id, score })),
        new QrelsCase({ expected: new Map(qrels.get(query)), weight: 1 }),
      );
      totals.add(scorecard, 1);
      return [
        query,
        Object.fromEntries(
          [...scorecard.ratios].map(([name, ratio]) => [name, ratio.value]),
        ),
      ];
    });

    assert.deepEqual(queries, golden.queries);
    assert.deepEqual(
      Object.fromEntries(
        Object.keys(golden.means).map((name) => [name, totals.get(name).value]),
      ),
      golden.means,
    );
  }),
);
