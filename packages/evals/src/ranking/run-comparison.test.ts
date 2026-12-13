import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';

import { RunComparison, type RunScores } from './index.ts';

// The expected numbers are what retrieval-eval's packages/compare gave for the
// same scores and seed before it moved here (#8072).

const queries = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10'];

function runScores(
  run: string,
  ndcg: readonly number[],
  mrr: readonly number[],
): RunScores {
  const byQuery = (values: readonly number[]) =>
    new Map(queries.map((query, at) => [query, values[at] ?? 0]));
  return {
    run,
    scores: new Map([
      ['nDCG@10', byQuery(ndcg)],
      ['MRR', byQuery(mrr)],
    ]),
  };
}

const bm25 = runScores(
  'bm25',
  [0.2, 0.3, 0.1, 0.5, 0.4, 0.2, 0.3, 0.6, 0.1, 0.2],
  [0.5, 0.25, 0.5, 1, 0.5, 0.2, 0.25, 1, 0.1, 0.5],
);
const dense = runScores(
  'dense',
  [0.5, 0.6, 0.4, 0.7, 0.6, 0.5, 0.6, 0.8, 0.4, 0.5],
  [1, 0.5, 0.5, 1, 1, 0.5, 0.5, 1, 0.5, 1],
);
const sparse = runScores(
  'sparse',
  [0.1, 0.1, 0, 0.3, 0.2, 0.1, 0.2, 0.4, 0, 0.1],
  [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
);
const measures = {
  'nDCG@10': { higherIsBetter: true },
  MRR: { higherIsBetter: true },
};
const coverage = { k: 10, unjudged: { bm25: 0, dense: 0.1, sparse: 0.2 } };

function seeded(seed: number): RunComparison {
  const generator = defaultRng(seed);
  return new RunComparison({
    resamples: 200,
    randomIndex: (n) => {
      const [index] = generator.integers(0, n, 1);
      if (index === undefined)
        throw new RangeError(`The generator gave no integer below ${n}`);
      return index;
    },
  });
}

test('runComparison.compare passes the primary measure of a change that is better on it, and tests its secondary measures in the family', () => {
  const result = seeded(7).compare(
    {
      comparison: 'bm25-vs-dense',
      evaluation: 'toy',
      design: {
        kind: 'many-to-one',
        baseline: 'bm25',
        changes: ['dense'],
        primary: 'nDCG@10',
        secondaries: ['MRR'],
      },
      test: { resamples: 200, seed: 7 },
    },
    [sparse, dense, bm25],
    measures,
    coverage,
  );

  assert.ok('verdicts' in result);
  const [verdicts] = result.verdicts;
  assert.equal(verdicts.gate, 'open');
  assert.deepEqual(
    {
      baseline: verdicts.baseline,
      change: verdicts.change,
      family: verdicts.family,
    },
    { baseline: 'bm25', change: 'dense', family: 1 },
  );
  assert.deepEqual(
    {
      name: verdicts.primary.verdict.name,
      improvements: verdicts.primary.verdict.improvements,
      regressions: verdicts.primary.verdict.regressions,
      ties: verdicts.primary.verdict.ties,
      difference: { ...verdicts.primary.verdict.difference },
      p: verdicts.primary.verdict.p,
      adjusted: verdicts.primary.adjusted,
      result: verdicts.primary.result,
    },
    {
      name: 'nDCG@10',
      improvements: 10,
      regressions: 0,
      ties: 0,
      difference: {
        low: 0.24,
        high: 0.29000000000000004,
        observed: 0.26999999999999996,
      },
      p: 0.01990049751243781,
      adjusted: 0.01990049751243781,
      result: 'better',
    },
  );
  assert.deepEqual(
    verdicts.secondaries.map((secondary) =>
      secondary.result === 'untested'
        ? secondary
        : {
            name: secondary.verdict.name,
            p: secondary.verdict.p,
            adjusted: secondary.adjusted,
            result: secondary.result,
          },
    ),
    [
      {
        name: 'MRR',
        p: 0.009950248756218905,
        adjusted: 0.01990049751243781,
        result: 'better',
      },
    ],
  );
});

test("runComparison.compare closes the gate of a change that is worse on the primary measure: a secondary measure's raw p below 0.05 is inconclusive with an adjusted p of 1", () => {
  const result = seeded(7).compare(
    {
      comparison: 'bm25-vs-sparse',
      evaluation: 'toy',
      design: {
        kind: 'many-to-one',
        baseline: 'bm25',
        changes: ['sparse'],
        primary: 'nDCG@10',
        secondaries: ['MRR'],
      },
      test: { resamples: 200, seed: 7 },
    },
    [bm25, sparse],
    measures,
    coverage,
  );

  assert.ok('verdicts' in result);
  const [verdicts] = result.verdicts;
  assert.equal(verdicts.gate, 'closed');
  assert.ok(verdicts.primary.result !== 'untested');
  assert.deepEqual(
    {
      p: verdicts.primary.verdict.p,
      adjusted: verdicts.primary.adjusted,
      result: verdicts.primary.result,
      observed: verdicts.primary.verdict.difference.observed,
    },
    {
      p: 0.01990049751243781,
      adjusted: 0.01990049751243781,
      result: 'worse',
      observed: -0.13999999999999999,
    },
  );
  const [secondary] = verdicts.secondaries;
  assert.ok(secondary !== undefined && secondary.result !== 'untested');
  assert.deepEqual(
    {
      p: secondary.verdict.p,
      raw: secondary.verdict.result,
      adjusted: secondary.adjusted,
      result: secondary.result,
    },
    {
      p: 0.009950248756218905,
      raw: 'better',
      adjusted: 1,
      result: 'inconclusive',
    },
  );
});

test("runComparison.compare gives every pair of an all-pairs design a verdict on each measure, each p adjusted by Holm over the measure's pairs", () => {
  const result = seeded(7).compare(
    {
      comparison: 'all',
      evaluation: 'toy',
      design: {
        kind: 'all-pairs',
        systems: ['bm25', 'dense', 'sparse'],
        measures: ['nDCG@10'],
      },
      test: { resamples: 200, seed: 7 },
    },
    [bm25, dense, sparse],
    measures,
    coverage,
  );

  assert.ok('families' in result);
  assert.deepEqual(
    result.families.map(({ measure, pairs }) => ({
      measure,
      pairs: pairs.map((pair) =>
        pair.result === 'untested'
          ? pair
          : {
              first: pair.first,
              second: pair.second,
              p: pair.verdict.p,
              adjusted: pair.adjusted,
              result: pair.result,
            },
      ),
    })),
    [
      {
        measure: 'nDCG@10',
        pairs: [
          {
            first: 'bm25',
            second: 'dense',
            p: 0.01990049751243781,
            adjusted: 0.029850746268656716,
            result: 'better',
          },
          {
            first: 'bm25',
            second: 'sparse',
            p: 0.009950248756218905,
            adjusted: 0.029850746268656716,
            result: 'worse',
          },
          {
            first: 'dense',
            second: 'sparse',
            p: 0.009950248756218905,
            adjusted: 0.029850746268656716,
            result: 'worse',
          },
        ],
      },
    ],
  );
});

test("runComparison.compare echoes the declaration and gives the coverage of the design's runs only, in the design's order", () => {
  const declared = {
    comparison: 'sparse-vs-bm25',
    evaluation: 'toy',
    design: {
      kind: 'many-to-one',
      baseline: 'sparse',
      changes: ['bm25'],
      primary: 'MRR',
      secondaries: [],
    },
    test: { resamples: 200, seed: 7 },
  } as const;

  const result = seeded(7).compare(
    declared,
    [bm25, dense, sparse],
    measures,
    coverage,
  );

  assert.deepEqual(
    {
      comparison: result.comparison,
      evaluation: result.evaluation,
      design: result.design,
      test: result.test,
    },
    declared,
  );
  assert.deepEqual(Object.entries(result.coverage.unjudged), [
    ['sparse', 0.2],
    ['bm25', 0],
  ]);
  assert.equal(result.coverage.k, 10);
});

const manyToOne = {
  comparison: 'bm25-vs-dense',
  evaluation: 'toy',
  design: {
    kind: 'many-to-one',
    baseline: 'bm25',
    changes: ['dense'],
    primary: 'nDCG@10',
    secondaries: ['MRR'],
  },
  test: { resamples: 200, seed: 7 },
} as const;

void test.each(
  [
    {
      refusal: 'a run of the design with no scores',
      scores: [bm25],
      measures,
      coverage,
      message:
        'bm25-vs-dense compares dense, and no scores are of it; scores of: bm25',
    },
    {
      refusal: 'a run of the design with no coverage',
      scores: [bm25, dense],
      measures,
      coverage: { k: 10, unjudged: { bm25: 0 } },
      message:
        'bm25-vs-dense compares dense, and no coverage is of it; coverage of: bm25',
    },
    {
      refusal: 'a measure of the design with no direction',
      scores: [bm25, dense],
      measures: { 'nDCG@10': { higherIsBetter: true } },
      coverage,
      message:
        'bm25-vs-dense compares MRR, and no measure is of it; measures: nDCG@10',
    },
    {
      refusal: 'a run whose scores lack a measure of the design',
      scores: [
        bm25,
        { run: 'dense', scores: new Map([['nDCG@10', new Map([['q1', 1]])]]) },
      ],
      measures,
      coverage,
      message: 'dense holds no MRR scores',
    },
    {
      refusal: 'runs that hold other queries for a measure',
      scores: [
        bm25,
        {
          run: 'dense',
          scores: new Map([
            [
              'nDCG@10',
              new Map([...queries.slice(1), 'q11'].map((q) => [q, 1])),
            ],
            ['MRR', new Map(queries.map((q) => [q, 1]))],
          ]),
        },
      ],
      measures,
      coverage,
      message:
        'bm25 and dense must hold the same queries for each measure; not in both: nDCG@10 q1, nDCG@10 q11',
    },
  ],
  ({ refusal, scores, measures: directions, coverage: covered, message }) =>
    test(`runComparison.compare refuses ${refusal} with a TypeError that names it`, () => {
      assert.throws(
        () => seeded(7).compare(manyToOne, scores, directions, covered),
        (error) => error instanceof TypeError && error.message === message,
      );
    }),
);

test('runComparison.compare compares only the measures of the design, so a run may hold measures that another lacks', () => {
  const withRecall: RunScores = {
    run: 'bm25',
    scores: new Map([
      ...bm25.scores,
      ['R@100', new Map(queries.map((query) => [query, 1]))],
    ]),
  };

  const result = seeded(7).compare(
    manyToOne,
    [withRecall, dense],
    measures,
    coverage,
  );

  assert.ok('verdicts' in result);
  assert.deepEqual(
    [
      result.verdicts[0].primary.verdict.name,
      ...result.verdicts[0].secondaries.map(({ verdict }) => verdict.name),
    ],
    ['nDCG@10', 'MRR'],
  );
});
