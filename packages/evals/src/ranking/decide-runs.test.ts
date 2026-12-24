import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import type { DecisionRule } from '../index.ts';
import { type RunScores, decideRuns } from './index.ts';

// Each run's scores: measure → the value of each query, from a function of the
// query's index.
const runScores = (
  run: string,
  queries: number,
  measures: Readonly<Record<string, (at: number) => number>>,
): RunScores => ({
  run,
  scores: new Map(
    Object.entries(measures).map(([measure, value]) => [
      measure,
      new Map(
        Array.from({ length: queries }, (_, at) => [`q${at + 1}`, value(at)]),
      ),
    ]),
  ),
});

const directions = [
  { name: 'nDCG@10', higherIsBetter: true },
  { name: 'P@10', higherIsBetter: true },
  { name: 'S@5', higherIsBetter: true },
  { name: 'MRR', higherIsBetter: true },
  { name: 'latency', higherIsBetter: false },
];

const declared = (rule: DecisionRule) => ({
  name: 'dense-over-bm25',
  evaluation: 'toy',
  baseline: 'bm25',
  change: 'dense',
  rule,
  test: { resamples: 1000, seed: 7 },
});

// A latency whose change is the baseline's give or take a few ms, in turn.
const latency = (at: number) => 100 + (at % 5) * 10;
const jitter = (at: number) => [-3, 3, -2, 2, 0][at % 5] ?? 0;

test('decideRuns ships a change whose success measure wins and whose guardrail is safe, and reports its secondary measure', () => {
  const bm25 = runScores('bm25', 30, {
    'nDCG@10': (at) => (at % 7) / 10,
    latency,
    MRR: (at) => (at % 3) / 4,
  });
  const dense = runScores('dense', 30, {
    'nDCG@10': (at) => (at % 7) / 10 + 0.1,
    latency: (at) => latency(at) + jitter(at),
    MRR: (at) => ((at + 1) % 3) / 4,
  });

  const result = decideRuns(
    declared({
      success: ['nDCG@10'],
      guardrails: [{ measure: 'latency', margin: { relative: 0.1 } }],
      secondaries: ['MRR'],
    }),
    [dense, bm25],
    directions,
  );

  assert.equal(result.decision, 'ship');
  // The declared test, with the marginal interval that the bounds are cut
  // from, as compareRuns names it (ADR 0023).
  assert.deepEqual(result.test, {
    resamples: 1000,
    seed: 7,
    interval: { method: 'bca', level: 0.95, quantile: 'linear' },
  });
  assert.deepEqual(
    result.measures.map((measure) => ({
      role: measure.role,
      measure: measure.measure,
      status: measure.status,
      paired: measure.paired,
    })),
    [
      { role: 'success', measure: 'nDCG@10', status: 'won', paired: 30 },
      { role: 'guardrail', measure: 'latency', status: 'safe', paired: 30 },
      { role: 'secondary', measure: 'MRR', status: 'reported', paired: 30 },
    ],
  );
  const [success, guardrail, secondary] = result.measures;
  assert.equal(success?.role, 'success');
  assert.equal(success.status, 'won');
  assert.deepEqual(
    {
      superiority: [
        success.superiority.level,
        success.superiority.threshold,
        success.superiority.low !== undefined,
      ],
      deterioration: [
        success.deterioration.level,
        success.deterioration.threshold,
        success.deterioration.high !== undefined,
      ],
    },
    // One success measure and one guardrail: two deterioration tests, each at
    // 0.05 / 2 (Prop 4.1).
    { superiority: [0.95, 0, true], deterioration: [0.975, 0, true] },
  );
  // A lower-is-better guardrail's non-inferiority test reads the high bound of
  // change − baseline against +margin, 0.1 of the baseline's 120 ms.
  assert.equal(guardrail?.role, 'guardrail');
  assert.equal(guardrail.status, 'safe');
  assert.deepEqual(
    {
      baseline: guardrail.baseline,
      threshold: guardrail.nonInferiority.threshold,
      readsHigh: guardrail.nonInferiority.high !== undefined,
      deteriorationReadsLow: guardrail.deterioration.low !== undefined,
    },
    {
      baseline: 120,
      threshold: 12,
      readsHigh: true,
      deteriorationReadsLow: true,
    },
  );
  assert.equal(secondary?.role, 'secondary');
  assert.equal(secondary.status, 'reported');
  assert.equal(secondary.interval.level, 0.95);
  assert.ok(secondary.interval.low <= 0);
  assert.ok(secondary.interval.high >= 0);
});

void test.each(
  [
    { scale: 'absolute', side: 'just inside', nudge: 1e-9, status: 'safe' },
    {
      scale: 'absolute',
      side: 'just outside',
      nudge: -1e-9,
      status: 'neutral',
    },
    { scale: 'relative', side: 'just inside', nudge: 1e-9, status: 'safe' },
    {
      scale: 'relative',
      side: 'just outside',
      nudge: -1e-9,
      status: 'neutral',
    },
  ] as const,
  ({ scale, side, nudge, status }) =>
    test(`decideRuns reads a guardrail ${side} its ${scale} margin as ${status}`, () => {
      // The change gains on some queries and loses on others, so its
      // non-inferiority bound lies below 0 and it is not worse beyond chance.
      const bm25 = runScores('bm25', 40, { MRR: () => 0.5 });
      const dense = runScores('dense', 40, {
        MRR: (at) =>
          0.5 + ([0.25, -0.25, 0, 0.125, -0.125][at % 5] ?? Number.NaN),
      });
      const decide = (margin: { absolute: number } | { relative: number }) =>
        decideRuns(
          declared({
            success: [],
            guardrails: [{ measure: 'MRR', margin }],
            secondaries: [],
          }),
          [bm25, dense],
          directions,
        );
      const [first] = decide({ absolute: 1 }).measures;
      assert.equal(first?.role, 'guardrail');
      assert.ok('nonInferiority' in first);
      const bound = first.nonInferiority.low ?? Number.NaN;
      assert.ok(bound < 0);
      const loss = -bound + nudge;

      const result = decide(
        scale === 'absolute'
          ? { absolute: loss }
          : { relative: loss / first.baseline },
      );

      const [guardrail] = result.measures;
      assert.equal(guardrail?.status, status);
      assert.equal(result.decision, status === 'safe' ? 'ship' : 'dont-ship');
    }),
);

test('decideRuns does not ship a change whose lower-is-better guardrail loses more than its margin', () => {
  const bm25 = runScores('bm25', 30, { 'nDCG@10': () => 0.4, latency });
  const dense = runScores('dense', 30, {
    'nDCG@10': () => 0.6,
    latency: (at) => latency(at) + 15 + jitter(at),
  });

  const result = decideRuns(
    declared({
      success: ['nDCG@10'],
      guardrails: [{ measure: 'latency', margin: { relative: 0.1 } }],
      secondaries: [],
    }),
    [bm25, dense],
    directions,
  );

  assert.deepEqual(
    result.measures.map(({ measure, status }) => [measure, status]),
    [
      ['nDCG@10', 'won'],
      ['latency', 'lost'],
    ],
  );
  assert.equal(result.decision, 'dont-ship');
});

test('decideRuns corrects the success measures with Bonferroni: a measure that wins alone is neutral beside a second one', () => {
  // P@10 gains 0.25 on 14 of 40 queries and loses 0.25 on 6: its bootstrap
  // bound at 0.95 is above 0, and at 0.975 it is not.
  const bm25 = runScores('bm25', 40, {
    'P@10': () => 0.5,
    'nDCG@10': () => 0.5,
  });
  const dense = runScores('dense', 40, {
    'P@10': (at) => 0.5 + (at < 14 ? 0.25 : at < 20 ? -0.25 : 0),
    'nDCG@10': () => 0.75,
  });
  const decide = (
    success: readonly ['nDCG@10' | 'P@10', ...('nDCG@10' | 'P@10')[]],
  ) =>
    decideRuns(
      declared({ success, guardrails: [], secondaries: [] }),
      [bm25, dense],
      directions,
    ).measures.map((measure) =>
      measure.role === 'success' && measure.status !== 'untested'
        ? [measure.measure, measure.status, measure.superiority.level]
        : [measure.measure, measure.status],
    );

  const alone = decide(['P@10']);
  const beside = decide(['nDCG@10', 'P@10']);

  assert.deepEqual(alone, [['P@10', 'won', 0.95]]);
  assert.deepEqual(beside, [
    ['nDCG@10', 'won', 0.975],
    ['P@10', 'neutral', 0.975],
  ]);
});

test('decideRuns does not ship a change that loses on a success measure, even when another one wins', () => {
  const bm25 = runScores('bm25', 30, { 'nDCG@10': () => 0.4, MRR: () => 0.6 });
  const dense = runScores('dense', 30, {
    'nDCG@10': (at) => 0.6 + (at % 3) / 100,
    MRR: (at) => 0.4 + (at % 3) / 100,
  });

  const result = decideRuns(
    declared({ success: ['nDCG@10', 'MRR'], guardrails: [], secondaries: [] }),
    [bm25, dense],
    directions,
  );

  assert.deepEqual(
    result.measures.map(({ measure, status }) => [measure, status]),
    [
      ['nDCG@10', 'won'],
      ['MRR', 'lost'],
    ],
  );
  assert.equal(result.decision, 'dont-ship');
});

test('decideRuns ships with no success measure when the guardrail holds: not worse than the baseline on S@5 by more than 0.03', () => {
  // agent-backlog #8214's rule. S@5 is 0 or 1 for each query; the change
  // flips 2 queries each way of 200.
  const bm25 = runScores('bm25', 200, {
    'S@5': (at) => (at % 4 === 0 ? 0 : 1),
  });
  const dense = runScores('dense', 200, {
    'S@5': (at) => {
      const baseline = at % 4 === 0 ? 0 : 1;
      return at === 0 || at === 4 ? 1 : at === 1 || at === 2 ? 0 : baseline;
    },
  });

  const result = decideRuns(
    declared({
      success: [],
      guardrails: [{ measure: 'S@5', margin: { absolute: 0.03 } }],
      secondaries: [],
    }),
    [bm25, dense],
    directions,
  );

  const [guardrail] = result.measures;
  assert.equal(guardrail?.role, 'guardrail');
  assert.equal(guardrail.status, 'safe');
  assert.equal(guardrail.difference, 0);
  assert.equal(guardrail.nonInferiority.threshold, -0.03);
  assert.equal(result.decision, 'ship');
});

test('decideRuns leaves a measure of one query untested, and a guardrail that is untested does not ship', () => {
  const bm25 = runScores('bm25', 1, { 'S@5': () => 1 });
  const dense = runScores('dense', 1, { 'S@5': () => 1 });

  const result = decideRuns(
    declared({
      success: [],
      guardrails: [{ measure: 'S@5', margin: { absolute: 0.03 } }],
      secondaries: [],
    }),
    [bm25, dense],
    directions,
  );

  assert.deepEqual(result.measures, [
    {
      role: 'guardrail',
      measure: 'S@5',
      higherIsBetter: true,
      paired: 1,
      ties: 1,
      margin: { absolute: 0.03 },
      status: 'untested',
    },
  ]);
  assert.equal(result.decision, 'dont-ship');
});

// Five guardrails beside one success measure. G1 loses 0.25 on 13 of 40
// queries and gains 0.25 on 5; G2 to G5 move both ways and even out. (With
// 12 losses, the high end of G1's 90% BCa interval is 0, which does not
// reject alone.)
const guarded = (g1: (at: number) => number) => {
  const even = (at: number) => [0.25, -0.25, 0, 0.125, -0.125][at % 5] ?? 0;
  return [
    runScores('bm25', 40, {
      'nDCG@10': () => 0.4,
      G1: () => 0.5,
      G2: () => 0.5,
      G3: () => 0.5,
      G4: () => 0.5,
      G5: () => 0.5,
    }),
    runScores('dense', 40, {
      'nDCG@10': () => 0.6,
      G1: (at) => 0.5 + g1(at),
      G2: (at) => 0.5 + even(at),
      G3: (at) => 0.5 + even(at),
      G4: (at) => 0.5 + even(at),
      G5: (at) => 0.5 + even(at),
    }),
  ];
};
const guardrailDirections = [
  { name: 'nDCG@10', higherIsBetter: true },
  { name: 'G1', higherIsBetter: true },
  { name: 'G2', higherIsBetter: true },
  { name: 'G3', higherIsBetter: true },
  { name: 'G4', higherIsBetter: true },
  { name: 'G5', higherIsBetter: true },
];
const fiveGuardrails = (['G1', 'G2', 'G3', 'G4', 'G5'] as const).map(
  (measure) => ({ measure, margin: { absolute: 1 } }),
);
const drifts = (at: number) => (at < 13 ? -0.25 : at < 18 ? 0.25 : 0);

test('decideRuns tests each deterioration at 0.05 over the success measures and guardrails (Prop 4.1), so neutral guardrails do not block a winning change', () => {
  const scores = guarded(drifts);

  const result = decideRuns(
    declared({
      success: ['nDCG@10'],
      guardrails: fiveGuardrails,
      secondaries: [],
    }),
    scores,
    guardrailDirections,
  );
  const [firstGuardrail] = fiveGuardrails;
  assert.ok(firstGuardrail);
  const alone = decideRuns(
    declared({
      success: [],
      guardrails: [firstGuardrail],
      secondaries: [],
    }),
    scores,
    guardrailDirections,
  );

  assert.deepEqual(
    result.measures.map(({ measure, status }) => [measure, status]),
    [
      ['nDCG@10', 'won'],
      ['G1', 'safe'],
      ['G2', 'safe'],
      ['G3', 'safe'],
      ['G4', 'safe'],
      ['G5', 'safe'],
    ],
  );
  assert.equal(result.decision, 'ship');
  const [, g1] = result.measures;
  assert.equal(g1?.role, 'guardrail');
  assert.equal(g1.status, 'safe');
  assert.equal(g1.deterioration.level, 1 - 0.05 / 6);
  // Tested alone, G1's deterioration test is at 0.05, and rejects.
  const [single] = alone.measures;
  assert.equal(single?.role, 'guardrail');
  assert.equal(single.status, 'lost');
  assert.equal(single.deterioration.level, 0.95);
});

test('decideRuns still does not ship a change with a real deterioration among many guardrails, even within its margin', () => {
  const result = decideRuns(
    declared({
      success: ['nDCG@10'],
      guardrails: fiveGuardrails,
      secondaries: [],
    }),
    guarded(() => -0.1),
    guardrailDirections,
  );

  assert.deepEqual(
    result.measures.map(({ measure, status }) => [measure, status]),
    [
      ['nDCG@10', 'won'],
      ['G1', 'lost'],
      ['G2', 'safe'],
      ['G3', 'safe'],
      ['G4', 'safe'],
      ['G5', 'safe'],
    ],
  );
  assert.equal(result.decision, 'dont-ship');
});

void test.each(
  [
    { direction: 'higher', higherIsBetter: true },
    { direction: 'lower', higherIsBetter: false },
  ] as const,
  ({ direction, higherIsBetter }) =>
    test(`decideRuns reads a bound equal to its threshold as no rejection: two identical runs on a ${direction}-is-better success measure are neutral`, () => {
      const bm25 = runScores('bm25', 20, { measure: (at) => (at % 4) / 4 });
      const dense = runScores('dense', 20, { measure: (at) => (at % 4) / 4 });

      const result = decideRuns(
        declared({ success: ['measure'], guardrails: [], secondaries: [] }),
        [bm25, dense],
        [{ name: 'measure', higherIsBetter }],
      );

      const [success] = result.measures;
      assert.equal(success?.role, 'success');
      assert.ok('superiority' in success);
      // Every resampled difference is 0, so both bounds sit on 0.
      assert.deepEqual(
        [
          success.superiority.low ?? success.superiority.high,
          success.deterioration.low ?? success.deterioration.high,
          success.status,
        ],
        [0, 0, 'neutral'],
      );
      assert.equal(result.decision, 'dont-ship');
    }),
);

void test.each(
  [
    {
      refusal: 'a measure named in two roles',
      rule: {
        success: ['nDCG@10'],
        guardrails: [{ measure: 'nDCG@10', margin: { absolute: 0.01 } }],
        secondaries: [],
      },
      scores: ['bm25', 'dense'],
      value: 0.5,
      change: 'dense',
      error: RangeError,
      message:
        'A decision rule names each measure once, in one role; named again: nDCG@10',
    },
    ...(
      [
        ['a negative margin', { relative: -0.01 }, '-0.01'],
        ['a margin of 0', { absolute: 0 }, '0'],
        ['an infinite margin', { absolute: Infinity }, 'Infinity'],
        ['a margin that is not a number', { absolute: Number.NaN }, 'NaN'],
      ] as const
    ).map(([refusal, margin, shown]) => ({
      refusal,
      rule: {
        success: [],
        guardrails: [{ measure: 'nDCG@10', margin }] as const,
        secondaries: [],
      },
      scores: ['bm25', 'dense'],
      value: 0.5,
      change: 'dense',
      error: RangeError,
      message: `The margin of nDCG@10 is a finite number above 0, not ${shown}`,
    })),
    {
      refusal: 'a relative margin of a measure whose baseline mean is 0',
      rule: {
        success: [],
        guardrails: [{ measure: 'nDCG@10', margin: { relative: 0.1 } }],
        secondaries: [],
      },
      scores: ['bm25', 'dense'],
      value: 0,
      change: 'dense',
      error: RangeError,
      message:
        "The relative margin of nDCG@10 is a share of the baseline's mean, and that mean is 0, not above 0: declare an absolute margin",
    },
    {
      refusal: 'a baseline and a change that name one run',
      rule: { success: ['nDCG@10'], guardrails: [], secondaries: [] },
      scores: ['bm25'],
      value: 0.5,
      change: 'bm25',
      error: RangeError,
      message:
        'Two experiments have the id "bm25": each experiment of a comparison has its own id',
    },
    {
      refusal: 'a measure with no direction',
      rule: { success: ['Recall@100'], guardrails: [], secondaries: [] },
      scores: ['bm25', 'dense'],
      value: 0.5,
      change: 'dense',
      error: TypeError,
      message:
        'A decision reads each measure in its direction; no direction is of Recall@100; directions: nDCG@10, P@10, S@5, MRR, latency',
    },
    {
      refusal: 'a run with no scores',
      rule: { success: ['nDCG@10'], guardrails: [], secondaries: [] },
      scores: ['bm25'],
      value: 0.5,
      change: 'dense',
      error: TypeError,
      message:
        'dense-over-bm25 compares dense, and no scores are of it; scores of: bm25',
    },
  ] satisfies readonly {
    refusal: string;
    rule: DecisionRule;
    scores: readonly string[];
    value: number;
    change: string;
    error: typeof RangeError | typeof TypeError;
    message: string;
  }[],
  ({ refusal, rule, scores, value, change, error, message }) =>
    test(`decideRuns refuses ${refusal} with a ${error.name} that names it`, () => {
      assert.throws(
        () =>
          decideRuns(
            { ...declared(rule), change },
            scores.map((run) => runScores(run, 3, { 'nDCG@10': () => value })),
            directions,
          ),
        (thrown) => thrown instanceof error && thrown.message === message,
      );
    }),
);

test('decideRuns refuses measures that name one score twice with a RangeError that names it', () => {
  const twice = [...directions, { name: 'latency', higherIsBetter: true }];
  const scores = ['bm25', 'dense'].map((run) =>
    runScores(run, 3, { 'nDCG@10': () => 0.5 }),
  );

  assert.throws(
    () =>
      decideRuns(
        declared({ success: ['nDCG@10'], guardrails: [], secondaries: [] }),
        scores,
        twice,
      ),
    {
      name: 'RangeError',
      message:
        'A list of measures names each measure once; named again: latency',
    },
  );
});
