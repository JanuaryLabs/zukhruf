import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Line, Ratio, RunLog, RunPair, type Weighted } from '../index.ts';
import { sample } from '../testing/sample.ts';
import { seeded } from '../testing/seeded.ts';
import { Cutoffs } from './index.ts';

// A run of the label whose tests give each name its ratio, one epoch each.
const log = (label: string, tests: Record<string, Record<string, Ratio>>) =>
  new RunLog(
    {
      id: `eval-${label}`,
      label,
      createdAt: new Date('2026-11-30T12:00:00Z'),
    },
    Object.entries(tests).map(([id, ratios]) => sample(id, ratios)),
  );

const line = (section: Cutoffs<string, Weighted>) => {
  const [primitive, ...rest] = section.primitives;
  assert.ok(primitive instanceof Line && rest.length === 0);
  return primitive;
};

const baseline = log('haiku', {
  a: { 'R@1': new Ratio(0, 2), 'R@5': new Ratio(1, 2) },
  b: { 'R@1': new Ratio(1, 3), 'R@5': new Ratio(2, 3) },
  c: { 'R@1': new Ratio(1, 1), 'R@5': new Ratio(1, 1) },
});
const change = log('deepseek', {
  a: { 'R@1': new Ratio(1, 2), 'R@5': new Ratio(2, 2) },
  b: { 'R@1': new Ratio(0, 3), 'R@5': new Ratio(3, 3) },
  c: { 'R@1': new Ratio(1, 1), 'R@5': new Ratio(1, 1) },
});

test('each point of a pair is the total of its run at its cut-off with the bootstrap interval, drawn run by run, baseline first', () => {
  const expected = seeded(7);
  const points = [baseline, change].map((run) =>
    ['R@1', 'R@5'].map((name) => {
      const interval = expected.interval(run.experiment(), name);
      assert.ok(interval !== undefined);
      return {
        value: run.experiment().total(name).ratio.quotient,
        ends: { low: interval.low, high: interval.high },
      };
    }),
  );

  const section = new Cutoffs(new RunPair(baseline, change), {
    score: 'R',
    cutoffs: [1, 5],
    bootstrap: seeded(7),
  });

  assert.deepEqual(
    { steps: line(section).steps, series: line(section).series },
    {
      steps: ['@1', '@5'],
      series: [
        { label: 'haiku', values: points[0] },
        { label: 'deepseek', values: points[1] },
      ],
    },
  );
});

test('the table has a row for each cut-off in the order given and a column for each run', () => {
  // One test: every resample is [a], so the interval of a value v is [v, v].
  const one = log('haiku', {
    a: { 'R@1': new Ratio(1, 4), 'R@10': new Ratio(3, 4) },
  });

  const section = new Cutoffs(one, {
    score: 'R',
    cutoffs: [10, 1],
    bootstrap: seeded(1),
  });

  assert.deepEqual(
    {
      columns: line(section).table.columns,
      rows: line(section).table.rows.map((cells) =>
        cells.map(({ text }) => text),
      ),
    },
    {
      columns: ['cut-off', 'haiku'],
      rows: [
        ['@10', '0.750 [0.750, 0.750]'],
        ['@1', '0.250 [0.250, 0.250]'],
      ],
    },
  );
});

void test.each(
  [
    {
      name: 'one run reads its first and last cut-off',
      input: log('haiku', {
        a: {
          'R@1': new Ratio(1, 4),
          'R@5': new Ratio(2, 4),
          'R@10': new Ratio(3, 4),
        },
      }),
      cutoffs: [1, 5, 10],
      claim:
        'R goes from 0.250 [0.250, 0.250] at @1 to 0.750 [0.750, 0.750] at @10 on haiku',
    },
    {
      name: 'one run with a value at one cut-off only names it',
      input: log('haiku', {
        a: { 'R@1': new Ratio(0, 0), 'R@5': new Ratio(2, 4) },
      }),
      cutoffs: [1, 5],
      claim:
        'R has a value at one cut-off only on haiku: 0.500 [0.500, 0.500] at @5',
    },
    {
      name: 'one run with no value at any cut-off says so',
      input: log('haiku', { a: { 'R@1': new Ratio(0, 0) } }),
      cutoffs: [1],
      claim: 'R has no value at any cut-off on haiku',
    },
    {
      name: 'a pair counts the cut-offs where the change is higher and lower, and reads the last',
      input: new RunPair(
        log('haiku', {
          a: {
            'R@1': new Ratio(2, 4),
            'R@3': new Ratio(2, 4),
            'R@5': new Ratio(2, 4),
            'R@10': new Ratio(2, 4),
          },
        }),
        log('deepseek', {
          a: {
            'R@1': new Ratio(1, 4),
            'R@3': new Ratio(2, 4),
            'R@5': new Ratio(3, 4),
            'R@10': new Ratio(4, 4),
          },
        }),
      ),
      cutoffs: [1, 3, 5, 10],
      claim:
        'deepseek has a higher R than haiku at 2 of 4 cut-offs and a lower one at 1; at @10, 1.000 [1.000, 1.000] against 0.500 [0.500, 0.500]',
    },
    {
      name: 'a pair over thousands of cut-offs counts them with a thousands separator',
      input: new RunPair(
        log('haiku', {
          a: Object.fromEntries(
            Array.from({ length: 2100 }, (_, at) => [
              `R@${at + 1}`,
              new Ratio(2, 4),
            ]),
          ),
        }),
        log('deepseek', {
          a: Object.fromEntries(
            Array.from({ length: 2100 }, (_, at) => [
              `R@${at + 1}`,
              new Ratio(at < 1050 ? 3 : 1, 4),
            ]),
          ),
        }),
      ),
      cutoffs: Array.from({ length: 2100 }, (_, at) => at + 1),
      claim:
        'deepseek has a higher R than haiku at 1,050 of 2,100 cut-offs and a lower one at 1,050; at @2100, 0.250 [0.250, 0.250] against 0.500 [0.500, 0.500]',
    },
    {
      name: 'a pair leaves out a cut-off where a run has no value',
      input: new RunPair(
        log('haiku', {
          a: { 'R@1': new Ratio(0, 0), 'R@5': new Ratio(3, 4) },
        }),
        log('deepseek', {
          a: { 'R@1': new Ratio(1, 4), 'R@5': new Ratio(1, 4) },
        }),
      ),
      cutoffs: [1, 5],
      claim:
        'deepseek has a higher R than haiku at 0 of 1 cut-offs and a lower one at 1; at @5, 0.250 [0.250, 0.250] against 0.750 [0.750, 0.750]',
    },
    {
      name: 'a pair with no cut-off valued in both runs says so',
      input: new RunPair(
        log('haiku', { a: { 'R@1': new Ratio(0, 0) } }),
        log('deepseek', { a: { 'R@1': new Ratio(1, 4) } }),
      ),
      cutoffs: [1],
      claim: 'No cut-off has a value of R on both haiku and deepseek',
    },
  ],
  ({ name, input, cutoffs, claim }) =>
    test(`the claim: ${name}`, () => {
      const section = new Cutoffs(input, {
        score: 'R',
        cutoffs,
        bootstrap: seeded(3),
      });

      assert.equal(section.claim, claim);
    }),
);

void test.each(
  [
    {
      name: 'the baseline',
      input: new RunPair(baseline, change),
      score: 'recal',
    },
    {
      name: 'the change',
      input: new RunPair(
        log('haiku', { a: { 'nDCG@1': new Ratio(1, 1) } }),
        log('deepseek', { a: { 'R@1': new Ratio(1, 1) } }),
      ),
      score: 'nDCG',
    },
  ],
  ({ name, input, score }) =>
    test(`a score that ${name} lacks is an Error, as Experiment#total throws`, () => {
      assert.throws(
        () => new Cutoffs(input, { score, cutoffs: [1], bootstrap: seeded(1) }),
        {
          name: 'Error',
          message: `No scorecard of the experiment gave a ratio named "${score}@1"`,
        },
      );
    }),
);

test('a cut-off that no run gives is an Error, as Experiment#total throws', () => {
  assert.throws(
    () =>
      new Cutoffs(baseline, {
        score: 'R',
        cutoffs: [1, 10],
        bootstrap: seeded(1),
      }),
    {
      name: 'Error',
      message: 'No scorecard of the experiment gave a ratio named "R@10"',
    },
  );
});

void test.each(
  [
    { cutoffs: [], message: 'A Cutoffs section needs a cut-off to show' },
    {
      cutoffs: [1, 0, 2.5],
      message: 'A cut-off is a positive whole number, not 0, 2.5',
    },
  ],
  ({ cutoffs, message }) =>
    test(`the cut-offs [${cutoffs.join(', ')}] are a RangeError`, () => {
      assert.throws(
        () =>
          new Cutoffs(baseline, {
            score: 'R',
            cutoffs,
            bootstrap: seeded(1),
          }),
        { name: 'RangeError', message },
      );
    }),
);
