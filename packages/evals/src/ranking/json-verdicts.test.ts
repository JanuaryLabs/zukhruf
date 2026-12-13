import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { DifferenceInterval } from '@zukhruf/statistics';

import {
  type AllPairsResult,
  JsonVerdicts,
  type ManyToOneResult,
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
  resamples: 100,
  nResamples: 100,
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
  primary: { verdict: tested, adjusted: 0.01, result: 'better' },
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
  test: { resamples: 100, seed: 42 },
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
  test: { resamples: 100, seed: 42 },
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
        },
        {
          first: 'bm25',
          second: 'sparse',
          verdict: { ...tested, result: 'worse' },
          adjusted: 0.03,
          result: 'inconclusive',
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
    "seed": 42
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
      message: '$ of the verdicts JSON is an object, not []',
    },
    {
      refusal: 'a design of another kind',
      text: JSON.stringify({
        ...manyToOne,
        design: { ...manyToOne.design, kind: 'one-to-one' },
      }),
      message:
        '$.design.kind of the verdicts JSON is one of "many-to-one", "all-pairs", not "one-to-one"',
    },
    {
      refusal: 'a many-to-one design with no change',
      text: JSON.stringify({
        ...manyToOne,
        design: { ...manyToOne.design, changes: [] },
      }),
      message:
        '$.design.changes of the verdicts JSON is an array of 1 item or more, not []',
    },
    {
      refusal: 'an all-pairs design of one run',
      text: JSON.stringify({
        ...allPairs,
        design: { ...allPairs.design, systems: ['bm25'] },
      }),
      message:
        '$.design.systems of the verdicts JSON is an array of 2 items or more, not ["bm25"]',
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
        '$.verdicts[0].primary.result of the verdicts JSON is one of "better", not "inconclusive"',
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
        '$.verdicts[0].secondaries[0].result of the verdicts JSON is one of "inconclusive", not "better"',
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
        '$.verdicts[0].primary.verdict.difference of the verdicts JSON is an object, not undefined',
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
      message:
        '$.coverage.unjudged.dense of the verdicts JSON is a number, not "0.05"',
    },
  ],
  ({ refusal, text, message }) =>
    test(`jsonVerdicts.parse refuses ${refusal} with a SyntaxError that names its path`, () => {
      assert.throws(
        () => new JsonVerdicts().parse(text),
        (error) => error instanceof SyntaxError && error.message === message,
      );
    }),
);
