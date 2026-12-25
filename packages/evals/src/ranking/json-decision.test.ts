import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  type DecisionResult,
  JsonDecision,
  RefusedDataError,
  type RunScores,
  decideRuns,
} from './index.ts';

const runScores = (
  run: string,
  measures: Readonly<Record<string, (at: number) => number>>,
): RunScores => ({
  run,
  scores: new Map(
    Object.entries(measures).map(([measure, value]) => [
      measure,
      new Map(Array.from({ length: 30 }, (_, at) => [`q${at + 1}`, value(at)])),
    ]),
  ),
});

// A decision with a measure of each role, one of them lower-is-better and one
// untested-free, as decideRuns gives it.
const decided = (): DecisionResult =>
  decideRuns(
    {
      name: 'dense-over-bm25',
      evaluation: 'toy',
      baseline: 'bm25',
      change: 'dense',
      rule: {
        success: ['nDCG@10'],
        guardrails: [{ measure: 'latency', margin: { relative: 0.1 } }],
        secondaries: ['MRR'],
      },
      test: { resamples: 300, seed: 7 },
    },
    [
      runScores('bm25', {
        'nDCG@10': (at) => (at % 7) / 10,
        latency: (at) => 100 + (at % 5) * 10,
        MRR: (at) => (at % 3) / 4,
      }),
      runScores('dense', {
        'nDCG@10': (at) => (at % 7) / 10 + 0.1,
        latency: (at) => 100 + (at % 5) * 10 + ([-3, 3, -2, 2, 0][at % 5] ?? 0),
        MRR: (at) => ((at + 1) % 3) / 4,
      }),
    ],
    [
      { name: 'nDCG@10', higherIsBetter: true },
      { name: 'latency', higherIsBetter: false },
      { name: 'MRR', higherIsBetter: true },
    ],
  );

test('JsonDecision reads back the decision that it writes, and writes the same bytes again', () => {
  const result = decided();
  const json = new JsonDecision();

  const text = json.stringify(result);
  const read = json.parse(text);

  assert.deepEqual(read, result);
  assert.equal(json.stringify(read), text);
  assert.deepEqual(Object.keys(at(JSON.parse(text))), [
    'name',
    'evaluation',
    'baseline',
    'change',
    'rule',
    'test',
    'decision',
    'measures',
  ]);
});

test('JsonDecision reads back an untested measure and a rule with no success measure', () => {
  const result: DecisionResult = {
    name: 'not-worse',
    evaluation: 'toy',
    baseline: 'search',
    change: 'agent',
    rule: {
      success: [],
      guardrails: [{ measure: 'S@5', margin: { absolute: 0.03 } }],
      secondaries: [],
    },
    test: {
      resamples: 300,
      seed: 7,
      interval: { method: 'bca', level: 0.95, quantile: 'linear' },
    },
    decision: 'dont-ship',
    measures: [
      {
        role: 'guardrail',
        measure: 'S@5',
        higherIsBetter: true,
        paired: 1,
        ties: 1,
        margin: { absolute: 0.03 },
        status: 'untested',
      },
    ],
  };
  const json = new JsonDecision();

  assert.deepEqual(json.parse(json.stringify(result)), result);
});

// The object or the list at a path of parsed JSON, which an edit changes.
function at(file: unknown, ...path: readonly (string | number)[]): object {
  let node = file;
  for (const key of path) {
    if (typeof node !== 'object' || node === null) break;
    node = Reflect.get(node, key);
  }
  if (typeof node === 'object' && node !== null) return node;
  throw new TypeError(`The JSON has no object at ${path.join('.')}`);
}

function list(file: unknown, key: string): unknown[] {
  const node = at(file, key);
  if (Array.isArray(node)) return node;
  throw new TypeError(`The JSON has no list at ${key}`);
}

// Each refusal edits the JSON of decided() and names the path it refuses.
void test.each(
  [
    {
      refusal: 'a status that its bounds do not give',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 0), { status: 'neutral' });
      },
      message:
        '$.measures[0].status of the decision JSON is "won", which its bounds give, not "neutral"',
    },
    {
      refusal: 'a guardrail status that its bounds do not give',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 1, 'nonInferiority'), { high: 13 });
      },
      message:
        '$.measures[1].status of the decision JSON is "neutral", which its bounds give, not "safe"',
    },
    {
      refusal: 'a decision that the statuses do not give',
      edit: (file: unknown) => {
        Object.assign(at(file), { decision: 'dont-ship' });
      },
      message:
        '$.decision of the decision JSON is "ship", which the statuses give, not "dont-ship"',
    },
    {
      refusal: 'a rule with no success measure and no guardrail',
      edit: (file: unknown) => {
        Object.assign(at(file), {
          rule: { success: [], guardrails: [], secondaries: ['MRR'] },
        });
      },
      message:
        '$.rule of the decision JSON is a rule with a success measure or a guardrail, not {"success":[],"guardrails":[],"secondaries":["MRR"]}',
    },
    {
      refusal: 'a rule that names a measure twice',
      edit: (file: unknown) => {
        Object.assign(at(file, 'rule'), { secondaries: ['nDCG@10'] });
      },
      message:
        '$.rule of the decision JSON is a rule that names each measure once, not {"success":["nDCG@10"],"guardrails":[{"measure":"latency","margin":{"relative":0.1}}],"secondaries":["nDCG@10"]}',
    },
    {
      refusal: 'a margin with both scales',
      edit: (file: unknown) => {
        Object.assign(at(file, 'rule', 'guardrails', 0), {
          margin: { absolute: 5, relative: 0.1 },
        });
      },
      message:
        '$.rule.guardrails[0].margin of the decision JSON is one of { "absolute": … } and { "relative": … }, not {"absolute":5,"relative":0.1}',
    },
    {
      refusal: 'a negative margin',
      edit: (file: unknown) => {
        Object.assign(at(file, 'rule', 'guardrails', 0), {
          margin: { relative: -0.1 },
        });
      },
      message:
        '$.rule.guardrails[0].margin.relative of the decision JSON is a finite number above 0, not -0.1',
    },
    {
      refusal: "a guardrail's margin that is not the rule's",
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 1), { margin: { relative: 0.2 } });
      },
      message:
        '$.measures[1].margin of the decision JSON is {"relative":0.1}, the rule\'s margin, not {"relative":0.2}',
    },
    {
      refusal: "measures that are not the rule's",
      edit: (file: unknown) => {
        list(file, 'measures').pop();
      },
      message:
        '$.measures of the decision JSON is the 3 measures of the rule, not ',
    },
    {
      refusal: "measures out of the rule's order",
      edit: (file: unknown) => {
        list(file, 'measures').reverse();
      },
      message:
        '$.measures[0].role of the decision JSON is one of "success", not "secondary"',
    },
    {
      refusal: 'a bound on the side that its direction does not test',
      edit: (file: unknown) => {
        const superiority = at(file, 'measures', 0, 'superiority');
        const low: unknown = Reflect.get(superiority, 'low');
        Object.assign(superiority, { high: low });
        Reflect.deleteProperty(superiority, 'low');
      },
      message:
        '$.measures[0].superiority.high of the decision JSON is missing: the test reads the low bound, not ',
    },
    {
      refusal: 'a bound at another level than the rule gives',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 0, 'superiority'), { level: 0.975 });
      },
      message:
        '$.measures[0].superiority.level of the decision JSON is 0.95, which the rule gives, not 0.975',
    },
    {
      refusal: 'a threshold that the margin and the baseline do not give',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 1, 'nonInferiority'), {
          threshold: 10,
        });
      },
      message:
        '$.measures[1].nonInferiority.threshold of the decision JSON is 12, which the rule gives, not 10',
    },
    {
      refusal: 'a secondary interval whose low is above its high',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 2, 'interval'), { low: 1 });
      },
      message:
        '$.measures[2].interval.high of the decision JSON is a number at least low (1), not 0.125',
    },
    {
      refusal: 'a margin of 0',
      edit: (file: unknown) => {
        Object.assign(at(file, 'rule', 'guardrails', 0), {
          margin: { relative: 0 },
        });
      },
      message:
        '$.rule.guardrails[0].margin.relative of the decision JSON is a finite number above 0, not 0',
    },
    {
      refusal: 'a relative margin of a measure whose baseline mean is 0',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 1), { baseline: 0, change: 0 });
      },
      message:
        '$.measures[1].baseline of the decision JSON is a mean above 0, as the relative margin of latency is a share of it, not 0',
    },
    {
      refusal: 'a difference that is not change − baseline',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 0), { difference: 42 });
      },
      message:
        '$.measures[0].difference of the decision JSON is change − baseline (',
    },
    {
      refusal: 'a negative paired count',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 0), { paired: -3 });
      },
      message:
        '$.measures[0].paired of the decision JSON is a whole number of 0 or more, not -3',
    },
    {
      refusal: 'more ties than paired tests',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 0), { ties: 99 });
      },
      message:
        '$.measures[0].ties of the decision JSON is a whole number from 0 to paired (30), not 99',
    },
    {
      refusal:
        'a superiority bound above the deterioration bound of the same distribution',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 0, 'superiority'), { low: 5 });
      },
      message:
        '$.measures[0].deterioration.high of the decision JSON is a number at least superiority.low (5), as both are quantiles of one distribution, not ',
    },
    {
      refusal:
        'a deterioration bound above the non-inferiority bound of a lower-is-better guardrail',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 1, 'deterioration'), { low: 50 });
      },
      message:
        '$.measures[1].nonInferiority.high of the decision JSON is a number at least deterioration.low (50), as both are quantiles of one distribution, not ',
    },
    {
      refusal: 'a deterioration bound at another level than the rule gives',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 0, 'deterioration'), {
          level: 0.95,
        });
      },
      message:
        '$.measures[0].deterioration.level of the decision JSON is 0.975, which the rule gives, not 0.95',
    },
    {
      refusal: 'a direction that is not a boolean',
      edit: (file: unknown) => {
        Object.assign(at(file, 'measures', 0), { higherIsBetter: 'yes' });
      },
      message:
        '$.measures[0].higherIsBetter of the decision JSON is a boolean, not "yes"',
    },
    {
      refusal:
        'a test with no marginal interval, as a file written before decisions named it',
      edit: (file: unknown) => {
        Reflect.deleteProperty(at(file, 'test'), 'interval');
      },
      message:
        '$.test.interval of the decision JSON is missing: the file was written before a decision named its marginal interval; decide the runs again',
    },
    {
      refusal:
        'a percentile marginal interval, as a file written before the marginal interval was BCa',
      edit: (file: unknown) => {
        Object.assign(at(file, 'test', 'interval'), { method: 'percentile' });
      },
      message:
        '$.test.interval.method of the decision JSON is "percentile": the file was written before the marginal interval was BCa; decide the runs again',
    },
    {
      refusal: 'a marginal interval of another method',
      edit: (file: unknown) => {
        Object.assign(at(file, 'test', 'interval'), { method: 'basic' });
      },
      message:
        '$.test.interval.method of the decision JSON is one of "bca", not "basic"',
    },
  ] as const,
  ({ refusal, edit, message }) =>
    test(`JsonDecision refuses ${refusal} with a RefusedDataError that names its path`, () => {
      const json = new JsonDecision();
      const file: unknown = JSON.parse(json.stringify(decided()));
      edit(file);

      assert.throws(
        () => json.parse(JSON.stringify(file)),
        (error) =>
          error instanceof RefusedDataError &&
          error.message.startsWith(message),
      );
    }),
);
