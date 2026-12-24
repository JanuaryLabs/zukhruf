import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { BcaInterval, Linear } from '@zukhruf/statistics';

import {
  type DecisionRule,
  Experiment,
  type Guardrail,
  PairedComparison,
  Ratio,
  RiskAwareDecision,
} from '../index.ts';

// An experiment whose test i holds each name's value at i, as Ratio(value, 1).
const experimentWith = (
  values: Readonly<Record<string, readonly number[]>>,
): Experiment => {
  const experiment = new Experiment();
  const tests = Object.values(values)[0]?.length ?? 0;
  for (let at = 0; at < tests; at++)
    experiment.add(
      `t${at}`,
      {
        ratios: new Map(
          Object.entries(values).map(([name, each]) => [
            name,
            new Ratio(each[at] ?? 0, 1),
          ]),
        ),
      },
      1,
    );
  return experiment;
};

test('RiskAwareDecision decides one change against its baseline experiment, each measure in the direction that its scorer declares', () => {
  const comparison = new PairedComparison({
    nResamples: 500,
    stream: () => {
      const generator = defaultRng(31957);
      return (n) => generator.integers(0, n, 1)[0] ?? Number.NaN;
    },
    interval: new BcaInterval({ alpha: 0.05, method: new Linear() }),
  });
  const rule = {
    success: ['recall'],
    guardrails: [{ measure: 'brier', margin: { absolute: 0.05 } }],
    secondaries: [],
  } as const;
  const tests = Array.from({ length: 20 }, (_, at) => at);
  const haiku = experimentWith({
    recall: tests.map((at) => (at % 4) / 4),
    brier: tests.map(() => 0.2),
  });
  const deepseek = experimentWith({
    recall: tests.map((at) => (at % 4) / 4 + 0.25),
    brier: tests.map((at) => 0.2 + (at % 2 === 0 ? 0.01 : -0.01)),
  });

  const decision = new RiskAwareDecision({
    rule,
    measures: [
      { name: 'recall', higherIsBetter: true },
      { name: 'brier', higherIsBetter: false },
    ],
    comparison,
  }).decide({
    baseline: { id: 'haiku', experiment: haiku },
    change: { id: 'deepseek', experiment: deepseek },
  });

  assert.deepEqual(
    {
      baseline: decision.baseline,
      change: decision.change,
      rule: decision.rule,
      decision: decision.decision,
      statuses: decision.measures.map(({ measure, status }) => [
        measure,
        status,
      ]),
    },
    {
      baseline: 'haiku',
      change: 'deepseek',
      rule,
      decision: 'ship',
      statuses: [
        ['recall', 'won'],
        ['brier', 'safe'],
      ],
    },
  );
});

test('RiskAwareDecision refuses a rule with no success measure and no guardrail, which a host can read from a file past the type', () => {
  const comparison = new PairedComparison({
    nResamples: 500,
    stream: () => {
      const generator = defaultRng(31957);
      return (n) => generator.integers(0, n, 1)[0] ?? Number.NaN;
    },
    interval: new BcaInterval({ alpha: 0.05, method: new Linear() }),
  });
  // @ts-expect-error The type refuses the rule too.
  const rule: DecisionRule = {
    success: [],
    guardrails: [],
    secondaries: ['MRR'],
  };

  assert.throws(
    () =>
      new RiskAwareDecision({
        rule,
        measures: [{ name: 'MRR', higherIsBetter: true }],
        comparison,
      }),
    {
      name: 'RangeError',
      message:
        'A decision rule has a success measure or a guardrail, not {"success":[],"guardrails":[],"secondaries":["MRR"]}',
    },
  );
});

test('A decision rule declares a success measure or a guardrail, and a margin is absolute or relative', () => {
  const guardrail: Guardrail = {
    measure: 'latency',
    margin: { relative: 0.1 },
  };
  const rules: readonly DecisionRule[] = [
    { success: ['nDCG@10'], guardrails: [], secondaries: [] },
    { success: [], guardrails: [guardrail], secondaries: ['MRR'] },
    { success: ['nDCG@10'], guardrails: [guardrail], secondaries: [] },
  ];

  // @ts-expect-error A rule with no success measure and no guardrail decides nothing.
  const empty: DecisionRule = { success: [], guardrails: [], secondaries: [] };
  const both: Guardrail = {
    measure: 'latency',
    // @ts-expect-error A margin is in the measure's units or a share of the baseline's mean, not both.
    margin: { absolute: 5, relative: 0.1 },
  };

  assert.equal(rules.length, 3);
  assert.deepEqual([empty.success, both.measure], [[], 'latency']);
});
