import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';

import { DifferenceInterval } from '@zukhruf/statistics';

import {
  type AllPairsResult,
  ContradictoryResultError,
  JsonVerdicts,
  type ManyToOneResult,
  RefusedDataError,
  RefusedValueError,
  TrecRes,
  compareRuns,
} from './index.ts';

const tested = {
  name: 'nDCG@10',
  improvements: 7,
  regressions: 1,
  ties: 2,
  tests: 10,
  result: 'better',
  difference: new DifferenceInterval(0.01, 0.2, 0.1),
  p: 0.01,
  smallestP: 0.002,
  resamples: 100,
  nResamples: 100,
  means: { baseline: 0.1, change: 0.2 },
  effectSize: { kind: 'standardized', value: 0.8 },
} as const;

const untested = {
  name: 'MRR',
  improvements: 0,
  regressions: 0,
  ties: 1,
  tests: 1,
  result: 'untested',
} as const;

const openGate = {
  baseline: 'bm25',
  change: 'dense',
  family: 1,
  gate: 'open',
  primary: {
    verdict: tested,
    adjusted: 0.01,
    result: 'better',
    simultaneous: { bounds: 'low', low: 0 },
  },
  secondaries: [{ verdict: untested, result: 'untested' }],
} as const;

const manyToOne: ManyToOneResult = {
  comparison: 'bm25-vs-dense',
  evaluation: 'toy',
  design: {
    kind: 'many-to-one',
    baseline: 'bm25',
    changes: ['dense'],
    primary: 'nDCG@10',
    secondaries: ['MRR'],
  },
  test: {
    resamples: 100,
    seed: 42,
    interval: { method: 'bca', level: 0.95, quantile: 'linear' },
  },
  coverage: { k: 10, unjudged: { bm25: 0, dense: 0.05 } },
  verdicts: [openGate],
};

const allPairs: AllPairsResult = {
  comparison: 'all',
  evaluation: 'toy',
  design: {
    kind: 'all-pairs',
    systems: ['bm25', 'dense', 'sparse'],
    measures: ['nDCG@10'],
  },
  test: {
    resamples: 100,
    seed: 42,
    interval: { method: 'bca', level: 0.95, quantile: 'linear' },
  },
  coverage: { k: 10, unjudged: { bm25: 0, dense: 0.05, sparse: 0.1 } },
  families: [
    {
      measure: 'nDCG@10',
      pairs: [
        {
          first: 'bm25',
          second: 'dense',
          verdict: tested,
          adjusted: 0.03,
          result: 'better',
          simultaneous: { bounds: 'low', low: 0 },
        },
        {
          first: 'bm25',
          second: 'sparse',
          verdict: { ...tested, result: 'worse' },
          adjusted: 0.03,
          result: 'inconclusive',
          simultaneous: {
            bounds: 'both',
            alpha: 0.05 / 3,
            low: -0.01,
            high: 0.22,
          },
        },
        {
          first: 'dense',
          second: 'sparse',
          verdict: untested,
          result: 'untested',
        },
      ],
    },
  ],
};

// A change worse beyond chance on its primary score, and its secondary score
// behind the closed gate: a simultaneous interval bounded only at 0, and one
// with no bound.
const closedGate: ManyToOneResult = {
  ...manyToOne,
  verdicts: [
    {
      baseline: 'bm25',
      change: 'dense',
      family: 1,
      gate: 'closed',
      primary: {
        verdict: {
          ...tested,
          result: 'worse',
          difference: new DifferenceInterval(-0.2, -0.01, -0.1),
          means: { baseline: 0.2, change: 0.1 },
          effectSize: { kind: 'constant', difference: -0.1 },
        },
        adjusted: 0.01,
        result: 'worse',
        simultaneous: { bounds: 'high', high: 0 },
      },
      secondaries: [
        {
          verdict: { ...tested, name: 'MRR', result: 'inconclusive' },
          adjusted: 0.01,
          result: 'inconclusive',
          simultaneous: { bounds: 'none' },
        },
      ],
    },
  ],
};

// An all-pairs result whose one pair is tested, with the result and the
// simultaneous interval of pair.
const onePair = (pair: Readonly<Record<string, unknown>>) =>
  JSON.stringify({
    ...allPairs,
    families: [
      {
        measure: 'nDCG@10',
        pairs: [
          {
            first: 'bm25',
            second: 'dense',
            verdict: tested,
            adjusted: 0.03,
            ...pair,
          },
        ],
      },
    ],
  });

test('jsonVerdicts.stringify writes the settings, then the coverage, then the verdicts, as JSON with a 2-space indent and a newline', () => {
  const { coverage, verdicts: _verdicts, ...settings } = manyToOne;

  const text = new JsonVerdicts().stringify({
    verdicts: [
      {
        baseline: 'bm25',
        change: 'dense',
        family: 0,
        gate: 'closed',
        primary: { verdict: untested, result: 'untested' },
        secondaries: [],
      },
    ],
    coverage,
    ...settings,
  });

  assert.equal(
    text,
    `{
  "comparison": "bm25-vs-dense",
  "evaluation": "toy",
  "design": {
    "kind": "many-to-one",
    "baseline": "bm25",
    "changes": [
      "dense"
    ],
    "primary": "nDCG@10",
    "secondaries": [
      "MRR"
    ]
  },
  "test": {
    "resamples": 100,
    "seed": 42,
    "interval": {
      "method": "bca",
      "level": 0.95,
      "quantile": "linear"
    }
  },
  "coverage": {
    "k": 10,
    "unjudged": {
      "bm25": 0,
      "dense": 0.05
    }
  },
  "verdicts": [
    {
      "baseline": "bm25",
      "change": "dense",
      "family": 0,
      "gate": "closed",
      "primary": {
        "verdict": {
          "name": "MRR",
          "improvements": 0,
          "regressions": 0,
          "ties": 1,
          "tests": 1,
          "result": "untested"
        },
        "result": "untested"
      },
      "secondaries": []
    }
  ]
}
`,
  );
});

void test.each(
  [
    { design: 'a many-to-one result', result: manyToOne },
    { design: 'an all-pairs result', result: allPairs },
    { design: 'a many-to-one result with a closed gate', result: closedGate },
  ],
  ({ design, result }) =>
    test(`jsonVerdicts.parse reads back ${design} that stringify wrote, each difference a DifferenceInterval, and stringify writes the same bytes again`, () => {
      const format = new JsonVerdicts();
      const text = format.stringify(result);

      const parsed = format.parse(text);

      assert.deepEqual(parsed, result);
      assert.equal(format.stringify(parsed), text);
    }),
);

test('jsonVerdicts.parse leaves out a key that the format does not know', () => {
  const parsed = new JsonVerdicts().parse(
    JSON.stringify({ ...manyToOne, writtenAt: '2026-12-13' }),
  );

  assert.deepEqual(parsed, manyToOne);
});

void test.each(
  [
    {
      refusal: 'an array',
      text: '[]',
      message: '$ is an object, not []',
    },
    {
      refusal: 'a design of another kind',
      text: JSON.stringify({
        ...manyToOne,
        design: { ...manyToOne.design, kind: 'one-to-one' },
      }),
      message:
        '$.design.kind is one of "many-to-one", "all-pairs", not "one-to-one"',
    },
    {
      refusal: 'a many-to-one design with no change',
      text: JSON.stringify({
        ...manyToOne,
        design: { ...manyToOne.design, changes: [] },
      }),
      message: '$.design.changes is an array of 1 item or more, not []',
    },
    {
      refusal: 'an all-pairs design of one run',
      text: JSON.stringify({
        ...allPairs,
        design: { ...allPairs.design, systems: ['bm25'] },
      }),
      message: '$.design.systems is an array of 2 items or more, not ["bm25"]',
    },
    {
      refusal: 'an open gate whose primary verdict is not better',
      text: JSON.stringify({
        ...manyToOne,
        verdicts: [
          {
            ...openGate,
            primary: { ...openGate.primary, result: 'inconclusive' },
          },
        ],
      }),
      message:
        '$.verdicts[0].primary.result is one of "better", not "inconclusive"',
    },
    {
      refusal: 'a closed gate with a secondary verdict that is better',
      text: JSON.stringify({
        ...manyToOne,
        verdicts: [
          {
            ...openGate,
            gate: 'closed',
            primary: { verdict: untested, result: 'untested' },
            secondaries: [
              { verdict: tested, adjusted: 0.01, result: 'better' },
            ],
          },
        ],
      }),
      message:
        '$.verdicts[0].secondaries[0].result is one of "inconclusive", not "better"',
    },
    {
      refusal: 'a tested verdict with no difference',
      text: JSON.stringify({
        ...manyToOne,
        verdicts: [
          {
            ...openGate,
            primary: {
              ...openGate.primary,
              verdict: { ...tested, difference: undefined },
            },
          },
        ],
      }),
      message:
        '$.verdicts[0].primary.verdict.difference is an object, not undefined',
    },
    {
      refusal:
        'a tested verdict with no simultaneous interval, as a file written before verdicts had one',
      text: JSON.stringify({
        ...manyToOne,
        verdicts: [
          {
            ...openGate,
            primary: { ...openGate.primary, simultaneous: undefined },
          },
        ],
      }),
      message:
        '$.verdicts[0].primary.simultaneous is missing: the file was written before a verdict carried its simultaneous interval; compare the runs again',
    },
    {
      refusal:
        'a tested verdict with no smallestP, as a file written before verdicts had one',
      text: onePair({
        verdict: { ...tested, smallestP: undefined },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message:
        '$.families[0].pairs[0].verdict.smallestP is missing: the file was written before a verdict carried its smallest p; compare the runs again',
    },
    ...[0, 1.5].map((smallestP) => ({
      refusal: `a tested verdict whose smallestP is ${smallestP}, outside (0, 1]`,
      text: onePair({
        verdict: { ...tested, p: 1, smallestP },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message: `$.families[0].pairs[0].verdict.smallestP is a p above 0 and at most 1, not ${smallestP}`,
    })),
    {
      refusal: 'a tested verdict whose smallestP is above its p',
      text: onePair({
        verdict: { ...tested, smallestP: 0.02 },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message:
        '$.families[0].pairs[0].verdict.smallestP is a number at most p (0.01), not 0.02',
    },
    {
      refusal: 'an inconclusive pair whose interval has no high',
      text: onePair({
        result: 'inconclusive',
        simultaneous: { bounds: 'both', alpha: 0.05, low: 0 },
      }),
      message:
        '$.families[0].pairs[0].simultaneous.high is a number, not undefined',
    },
    {
      refusal: 'a better pair whose half-line starts at a number other than 0',
      text: onePair({
        result: 'better',
        simultaneous: { bounds: 'low', low: 0.01 },
      }),
      message: '$.families[0].pairs[0].simultaneous.low is 0, not 0.01',
    },
    {
      refusal:
        'a better pair with two bounds, which only an inconclusive pair has',
      text: onePair({
        result: 'better',
        simultaneous: { bounds: 'both', alpha: 0.05, low: 0.01, high: 0.2 },
      }),
      message:
        '$.families[0].pairs[0].simultaneous.bounds is one of "low", "high", not "both"',
    },
    {
      refusal:
        'an inconclusive pair with a half-line, which only a better or worse pair has',
      text: onePair({
        result: 'inconclusive',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message:
        '$.families[0].pairs[0].simultaneous.bounds is one of "both", "none", not "low"',
    },
    {
      refusal: 'an inconclusive pair whose low is above its high',
      text: onePair({
        result: 'inconclusive',
        simultaneous: { bounds: 'both', alpha: 0.05, low: 0.2, high: 0.1 },
      }),
      message:
        '$.families[0].pairs[0].simultaneous.high is a number at least low (0.2), not 0.1',
    },
    ...[0, 1].map((alpha) => ({
      refusal: `an inconclusive pair at the local level ${alpha}`,
      text: onePair({
        result: 'inconclusive',
        simultaneous: { bounds: 'both', alpha, low: -0.1, high: 0.1 },
      }),
      message: `$.families[0].pairs[0].simultaneous.alpha is a level above 0 and below 1, not ${alpha}`,
    })),
    {
      refusal:
        'an inconclusive pair whose interval has a level in place of alpha, as a file written before intervals carried alpha',
      text: onePair({
        result: 'inconclusive',
        simultaneous: { bounds: 'both', level: 0.975, low: -0.1, high: 0.1 },
      }),
      message:
        '$.families[0].pairs[0].simultaneous.alpha is missing: the file was written before an inconclusive interval carried its local level alpha; compare the runs again',
    },
    {
      refusal:
        'a tested verdict with no means, as a file written before verdicts had them',
      text: onePair({
        verdict: { ...tested, means: undefined },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message:
        '$.families[0].pairs[0].verdict.means is missing: the file was written before a verdict carried the means of its runs; compare the runs again',
    },
    {
      refusal:
        'a tested verdict with no effect size, as a file written before verdicts had one',
      text: onePair({
        verdict: { ...tested, effectSize: undefined },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message:
        '$.families[0].pairs[0].verdict.effectSize is missing: the file was written before a verdict carried its effect size; compare the runs again',
    },
    {
      refusal:
        'a test with no marginal interval, as a file written before comparisons named it',
      text: JSON.stringify({
        ...allPairs,
        test: { resamples: 100, seed: 42 },
      }),
      message:
        '$.test.interval is missing: the file was written before a comparison named its marginal interval; compare the runs again',
    },
    {
      refusal: 'a tested verdict whose means differ by another difference',
      text: onePair({
        verdict: { ...tested, means: { baseline: 0.1, change: 0.3 } },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message:
        '$.families[0].pairs[0].verdict.means is means whose difference is the observed difference (0.1), not {"baseline":0.1,"change":0.3}',
    },
    {
      refusal: 'a tested verdict whose effect size is of another kind',
      text: onePair({
        verdict: { ...tested, effectSize: { kind: 'cohen', value: 0.8 } },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message:
        '$.families[0].pairs[0].verdict.effectSize.kind is one of "standardized", "constant", not "cohen"',
    },
    {
      refusal: 'a constant effect size with no difference',
      text: onePair({
        verdict: { ...tested, effectSize: { kind: 'constant', value: 0.8 } },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      }),
      message:
        '$.families[0].pairs[0].verdict.effectSize.difference is a number, not undefined',
    },
    {
      refusal: 'a marginal interval of another method',
      text: JSON.stringify({
        ...allPairs,
        test: {
          ...allPairs.test,
          interval: { ...allPairs.test.interval, method: 'basic' },
        },
      }),
      message: '$.test.interval.method is one of "bca", not "basic"',
    },
    {
      refusal:
        'a percentile marginal interval, which a file written before the interval was BCa holds',
      text: JSON.stringify({
        ...allPairs,
        test: {
          ...allPairs.test,
          interval: { ...allPairs.test.interval, method: 'percentile' },
        },
      }),
      message:
        '$.test.interval.method is "percentile": the file was written before the marginal interval was BCa; compare the runs again',
    },
    ...[0, 1].map((level) => ({
      refusal: `a marginal interval at the level ${level}`,
      text: JSON.stringify({
        ...allPairs,
        test: {
          ...allPairs.test,
          interval: { ...allPairs.test.interval, level },
        },
      }),
      message: `$.test.interval.level is a level above 0 and below 1, not ${level}`,
    })),
    {
      refusal: 'a marginal interval whose quantile method NumPy does not name',
      text: JSON.stringify({
        ...allPairs,
        test: {
          ...allPairs.test,
          interval: { ...allPairs.test.interval, quantile: 'type7' },
        },
      }),
      message:
        '$.test.interval.quantile is one of "inverted_cdf", "averaged_inverted_cdf", "closest_observation", "interpolated_inverted_cdf", "hazen", "weibull", "linear", "median_unbiased", "normal_unbiased", "lower", "higher", "midpoint", "nearest", not "type7"',
    },
    {
      refusal: 'a coverage that is not a number',
      text: JSON.stringify({
        ...allPairs,
        coverage: {
          k: 10,
          unjudged: { ...allPairs.coverage.unjudged, dense: '0.05' },
        },
      }),
      message: '$.coverage.unjudged.dense is a number, not "0.05"',
    },
  ],
  ({ refusal, text, message }) =>
    test(`jsonVerdicts.parse refuses ${refusal} with a RefusedDataError that names its path`, () => {
      assert.throws(
        () => new JsonVerdicts().parse(text),
        (error) =>
          error instanceof RefusedDataError && error.message === message,
      );
    }),
);

void test.each(
  [
    {
      file: 'means that do not differ by the observed difference',
      leaf: ContradictoryResultError,
      pair: {
        verdict: { ...tested, means: { baseline: 0.1, change: 0.3 } },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      },
    },
    {
      file: 'means that are no numbers',
      leaf: RefusedValueError,
      pair: {
        verdict: { ...tested, means: { baseline: '0.1', change: 0.3 } },
        result: 'better',
        simultaneous: { bounds: 'low', low: 0 },
      },
    },
    {
      file: 'the bounds of an inconclusive pair on a better one',
      leaf: ContradictoryResultError,
      pair: { result: 'better', simultaneous: { bounds: 'none' } },
    },
    {
      file: 'bounds that the format does not know',
      leaf: RefusedValueError,
      pair: { result: 'better', simultaneous: { bounds: 'left' } },
    },
  ],
  ({ file, leaf, pair }) =>
    test(`jsonVerdicts.parse refuses ${file} with a ${leaf.name}`, () => {
      assert.throws(() => new JsonVerdicts().parse(onePair(pair)), leaf);
    }),
);

// The per-query scores of three runs, as trec_eval -q wrote them.
const runs = [
  new TrecRes().parse(`runid all bm25
nDCG@10 q1 0.2
nDCG@10 q2 0.3
nDCG@10 q3 0.1
nDCG@10 q4 0.5
`),
  new TrecRes().parse(`runid all dense
nDCG@10 q1 0.5
nDCG@10 q2 0.6
nDCG@10 q3 0.4
nDCG@10 q4 0.7
`),
  new TrecRes().parse(`runid all sparse
nDCG@10 q1 0.1
nDCG@10 q2 0.1
nDCG@10 q3 0
nDCG@10 q4 0.3
`),
];

void test.each(
  [
    {
      kind: 'many-to-one',
      design: {
        kind: 'many-to-one',
        baseline: 'bm25',
        changes: ['dense', 'sparse'],
        primary: 'nDCG@10',
        secondaries: [],
      },
      edit: 'lacks a run of the design',
      unjudged: { bm25: 0, sparse: 0.2 },
      message:
        '$.coverage.unjudged: lexical-vs-dense compares dense, and no coverage is of it; coverage of: bm25, sparse',
    },
    {
      kind: 'many-to-one',
      design: {
        kind: 'many-to-one',
        baseline: 'bm25',
        changes: ['dense', 'sparse'],
        primary: 'nDCG@10',
        secondaries: [],
      },
      edit: 'holds a run outside the design',
      unjudged: { bm25: 0, dense: 0.1, sparse: 0.2, splade: 0.3 },
      message:
        '$.coverage.unjudged: lexical-vs-dense does not compare splade, and coverage is of it; lexical-vs-dense compares: bm25, dense, sparse',
    },
  ] as const,
  ({ kind, design, edit, unjudged, message }) =>
    test(`jsonVerdicts.parse refuses the ${kind} verdicts of compareRuns once their coverage ${edit}, naming the comparison and the run, and reads them back whole`, () => {
      const format = new JsonVerdicts();
      const result = compareRuns(
        {
          comparison: 'lexical-vs-dense',
          evaluation: 'toy',
          design,
          test: { resamples: 50, seed: 7 },
        },
        runs,
        [{ name: 'nDCG@10', higherIsBetter: true }],
        { k: 10, unjudged: { bm25: 0, dense: 0.1, sparse: 0.2 } },
      );
      const text = format.stringify(result);
      const edited = format.stringify({
        ...result,
        coverage: { k: result.coverage.k, unjudged },
      });

      assert.equal(format.stringify(format.parse(text)), text);
      assert.throws(
        () => format.parse(edited),
        (error) =>
          error instanceof ContradictoryResultError &&
          error.message === message,
      );
    }),
);
