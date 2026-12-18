import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { type RunScores, compareRuns } from './index.ts';

// The expected numbers are NumPy 2.5.4's for the same scores and seed: each
// verdict's bootstrap and permutation test, in the form of
// ../scoring/fixtures/paired-comparison/generate.py, drawn from default_rng of
// the SHA-256 of its JSON [seed, baseline, change, measure] (#8224).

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
const measures = [
  { name: 'nDCG@10', higherIsBetter: true },
  { name: 'MRR', higherIsBetter: true },
];
const coverage = { k: 10, unjudged: { bm25: 0, dense: 0.1, sparse: 0.2 } };

test('compareRuns passes the primary measure of a change that is better on it, and tests its secondary measures in the family', () => {
  const result = compareRuns(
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
      difference: Object.assign({}, verdicts.primary.verdict.difference),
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
        high: 0.2902500000000001,
        observed: 0.26999999999999996,
      },
      p: 0.009950248756218905,
      adjusted: 0.009950248756218905,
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
        p: 0.01990049751243781,
        adjusted: 0.01990049751243781,
        result: 'better',
      },
    ],
  );
});

test("compareRuns closes the gate of a change that is worse on the primary measure: a secondary measure's raw p below 0.05 is inconclusive with an adjusted p of 1", () => {
  const result = compareRuns(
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
      p: 0.009950248756218905,
      adjusted: 0.009950248756218905,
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

test("compareRuns gives every pair of an all-pairs design a verdict on each measure, each p adjusted by Holm over the measure's pairs", () => {
  const result = compareRuns(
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
            p: 0.009950248756218905,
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

test("compareRuns echoes the declaration, names its marginal interval and gives the coverage of the design's runs only, in the design's order", () => {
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

  const result = compareRuns(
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
    {
      ...declared,
      test: {
        ...declared.test,
        interval: { method: 'percentile', level: 0.95, quantile: 'linear' },
      },
    },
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
      measures: [{ name: 'nDCG@10', higherIsBetter: true }],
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
    test(`compareRuns refuses ${refusal} with a TypeError that names it`, () => {
      assert.throws(
        () => compareRuns(manyToOne, scores, directions, covered),
        (error) => error instanceof TypeError && error.message === message,
      );
    }),
);

test("compareRuns echoes an all-pairs declaration, names its marginal interval and gives the coverage of the design's runs only, in the design's order", () => {
  const declared = {
    comparison: 'sparse-and-dense',
    evaluation: 'toy',
    design: {
      kind: 'all-pairs',
      systems: ['sparse', 'dense'],
      measures: ['MRR'],
    },
    test: { resamples: 200, seed: 7 },
  } as const;

  const result = compareRuns(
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
    {
      ...declared,
      test: {
        ...declared.test,
        interval: { method: 'percentile', level: 0.95, quantile: 'linear' },
      },
    },
  );
  assert.deepEqual(Object.entries(result.coverage.unjudged), [
    ['sparse', 0.2],
    ['dense', 0.1],
  ]);
  assert.equal(result.coverage.k, 10);
});

const allPairs = {
  comparison: 'all',
  evaluation: 'toy',
  design: {
    kind: 'all-pairs',
    systems: ['bm25', 'dense', 'sparse'],
    measures: ['nDCG@10', 'MRR'],
  },
  test: { resamples: 200, seed: 7 },
} as const;

void test.each(
  [
    {
      refusal: 'a run of the design with no scores',
      scores: [bm25, dense],
      measures,
      coverage,
      message:
        'all compares sparse, and no scores are of it; scores of: bm25, dense',
    },
    {
      refusal: 'a run of the design with no coverage',
      scores: [bm25, dense, sparse],
      measures,
      coverage: { k: 10, unjudged: { bm25: 0, dense: 0.1 } },
      message:
        'all compares sparse, and no coverage is of it; coverage of: bm25, dense',
    },
    {
      refusal: 'a measure of the design with no direction',
      scores: [bm25, dense, sparse],
      measures: [{ name: 'nDCG@10', higherIsBetter: true }],
      coverage,
      message: 'all compares MRR, and no measure is of it; measures: nDCG@10',
    },
    {
      refusal: 'a run whose scores lack a measure of the design',
      scores: [
        bm25,
        dense,
        { run: 'sparse', scores: new Map([['nDCG@10', new Map([['q1', 1]])]]) },
      ],
      measures,
      coverage,
      message: 'sparse holds no MRR scores',
    },
  ],
  ({ refusal, scores, measures: directions, coverage: covered, message }) =>
    test(`compareRuns refuses, in an all-pairs design, ${refusal} with a TypeError that names it`, () => {
      assert.throws(
        () => compareRuns(allPairs, scores, directions, covered),
        (error) => error instanceof TypeError && error.message === message,
      );
    }),
);

test('compareRuns compares only the measures of the design, so a run may hold measures that another lacks', () => {
  const withRecall: RunScores = {
    run: 'bm25',
    scores: new Map([
      ...bm25.scores,
      ['R@100', new Map(queries.map((query) => [query, 1]))],
    ]),
  };

  const result = compareRuns(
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

// Each design below draws other verdicts before the one it reads, so one
// generator for all of them would move it.
test("a measure's verdict is the same whether or not the design declares other measures and changes beside it", () => {
  const denseVerdict = (
    changes: readonly ['dense' | 'sparse', ...('dense' | 'sparse')[]],
    secondaries: readonly string[],
  ) => {
    const result = compareRuns(
      {
        comparison: 'bm25-vs-dense',
        evaluation: 'toy',
        design: {
          kind: 'many-to-one',
          baseline: 'bm25',
          changes,
          primary: 'MRR',
          secondaries,
        },
        test: { resamples: 200, seed: 7 },
      },
      [bm25, dense, sparse],
      measures,
      coverage,
    );
    assert.ok('verdicts' in result);
    const found = result.verdicts.find(({ change }) => change === 'dense');
    assert.ok(found !== undefined);
    return found.primary.verdict;
  };

  const alone = denseVerdict(['dense'], []);

  const beside = denseVerdict(['sparse', 'dense'], ['nDCG@10']);

  assert.ok(alone.result !== 'untested');
  assert.deepEqual(beside, alone);
});

test("a pair's verdict on a measure is the same whether or not the all-pairs design declares other measures and runs beside it", () => {
  const denseSparseVerdict = (
    systems: readonly [string, string, ...string[]],
    compared: readonly [string, ...string[]],
  ) => {
    const result = compareRuns(
      {
        comparison: 'all',
        evaluation: 'toy',
        design: { kind: 'all-pairs', systems, measures: compared },
        test: { resamples: 200, seed: 7 },
      },
      [bm25, dense, sparse],
      measures,
      coverage,
    );
    assert.ok('families' in result);
    const pair = result.families
      .find(({ measure }) => measure === 'nDCG@10')
      ?.pairs.find(
        ({ first, second }) => first === 'dense' && second === 'sparse',
      );
    assert.ok(pair !== undefined);
    return pair.verdict;
  };

  const alone = denseSparseVerdict(['dense', 'sparse'], ['nDCG@10']);

  const beside = denseSparseVerdict(
    ['bm25', 'dense', 'sparse'],
    ['MRR', 'nDCG@10'],
  );

  assert.ok(alone.result !== 'untested');
  assert.deepEqual(beside, alone);
});

test('two comparisons of one seed give the same verdicts', () => {
  const first = compareRuns(manyToOne, [bm25, dense], measures, coverage);

  const second = compareRuns(manyToOne, [bm25, dense], measures, coverage);

  assert.deepEqual(second, first);
});

test('two seeds draw other resamples, so the intervals of their verdicts differ', () => {
  const intervals = (seed: number) => {
    const result = compareRuns(
      { ...manyToOne, test: { resamples: 200, seed } },
      [bm25, dense],
      measures,
      coverage,
    );
    assert.ok('verdicts' in result);
    const [{ primary, secondaries }] = result.verdicts;
    return [primary, ...secondaries].map(({ verdict }) =>
      verdict.result === 'untested'
        ? verdict.result
        : [verdict.difference.low, verdict.difference.high],
    );
  };

  assert.notDeepEqual(intervals(8), intervals(7));
});

test('the resamples of the declaration are the resamples of its verdicts, so two counts give other intervals', () => {
  const interval = (resamples: number) => {
    const result = compareRuns(
      { ...manyToOne, test: { resamples, seed: 7 } },
      [bm25, dense],
      measures,
      coverage,
    );
    assert.ok('verdicts' in result);
    const [{ primary }] = result.verdicts;
    assert.ok(primary.verdict.result !== 'untested');
    return primary.verdict.difference;
  };

  assert.notDeepEqual(interval(50), interval(200));
});

test('compareRuns refuses measures that name one score twice with a RangeError that names it', () => {
  const twice = [...measures, { name: 'MRR', higherIsBetter: false }];

  assert.throws(() => compareRuns(manyToOne, [bm25, dense], twice, coverage), {
    name: 'RangeError',
    message: 'A list of measures names each measure once; named again: MRR',
  });
});
