import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Heatmap, Ratio, RunLog, RunPair, type Weighted } from '../index.ts';
import { sample } from '../testing/sample.ts';
import { TestScores } from './index.ts';

// The ratios of one score in each epoch of each test.
type Epochs = Record<string, readonly Ratio[]>;

const log = (label: string, tests: Epochs) =>
  new RunLog(
    {
      id: `eval-${label}`,
      label,
      createdAt: new Date('2026-11-30T12:00:00Z'),
    },
    Object.entries(tests).flatMap(([id, ratios]) =>
      ratios.map((ratio, epoch) => sample(id, { 'nDCG@10': ratio }, { epoch })),
    ),
  );

const pairOf = (baseline: Epochs, change: Epochs) =>
  new RunPair(log('haiku', baseline), log('deepseek', change));

// One epoch of each test, its value a ratio of 8.
const eighths = (values: Record<string, number>): Epochs =>
  Object.fromEntries(
    Object.entries(values).map(([id, part]) => [id, [new Ratio(part, 8)]]),
  );

const heatmap = (section: TestScores<string, Weighted>) => {
  const [primitive, ...rest] = section.primitives;
  assert.ok(primitive instanceof Heatmap);
  assert.equal(rest.length, 0);
  return primitive;
};

test('the rows go from the largest gain to the largest loss, ties by test id, and the tests without a value in both runs go last by id', () => {
  const section = new TestScores(
    pairOf(
      {
        ...eighths({ d: 4, b: 2, a: 1, c: 6, e: 3 }),
        z: [new Ratio(0, 0)],
        y: [new Ratio(1, 8)],
      },
      {
        ...eighths({ d: 4, b: 5, a: 4, c: 2, e: 3, y: 0 }),
        z: [new Ratio(1, 8)],
      },
    ),
    { score: 'nDCG@10' },
  );

  assert.deepEqual(heatmap(section).rows, ['a', 'b', 'd', 'e', 'y', 'c', 'z']);
});

test('the columns are the baseline and the change, and each cell is the mean of the epochs of its test in its run, NaN where it has none', () => {
  const section = new TestScores(
    pairOf(
      { a: [new Ratio(1, 4), new Ratio(3, 4)], b: [new Ratio(0, 0)] },
      { a: [new Ratio(1, 1), new Ratio(1, 1)], b: [new Ratio(1, 4)] },
    ),
    { score: 'nDCG@10' },
  );

  assert.deepEqual(
    {
      columns: heatmap(section).columns,
      rows: heatmap(section).rows,
      values: heatmap(section).values,
    },
    {
      columns: ['haiku', 'deepseek'],
      rows: ['a', 'b'],
      values: [
        [0.5, 1],
        [Number.NaN, 0.25],
      ],
    },
  );
});

test('a test whose epochs give no ratio of the score has an empty cell, not 0', () => {
  const section = new TestScores(
    new RunPair(
      new RunLog(
        {
          id: 'eval-1',
          label: 'haiku',
          createdAt: new Date(Date.UTC(2026, 0, 1)),
        },
        [
          sample('a', { 'nDCG@10': new Ratio(1, 2) }),
          sample('b', { 'R@10': new Ratio(1, 2) }),
        ],
      ),
      log('deepseek', eighths({ a: 4, b: 4 })),
    ),
    { score: 'nDCG@10' },
  );

  assert.deepEqual(heatmap(section).values, [
    [0.5, 0.5],
    [Number.NaN, 0.5],
  ]);
});

test('the table gives each row with its values and its move, a dash where a value is missing', () => {
  const section = new TestScores(
    pairOf(
      { ...eighths({ a: 2, b: 4 }), c: [new Ratio(0, 0)] },
      eighths({ a: 4, b: 1, c: 8 }),
    ),
    { score: 'nDCG@10' },
  );

  assert.deepEqual(
    {
      columns: heatmap(section).table.columns,
      rows: heatmap(section).table.rows.map((cells) =>
        cells.map(({ text }) => text),
      ),
    },
    {
      columns: ['test', 'haiku', 'deepseek', 'moved'],
      rows: [
        ['a', '0.250', '0.500', '+0.250'],
        ['b', '0.500', '0.125', '-0.375'],
        ['c', '—', '1.000', '—'],
      ],
    },
  );
});

void test.each(
  [
    {
      name: 'up, down and the same',
      baseline: eighths({ a: 1, b: 2, c: 3, d: 4 }),
      change: eighths({ a: 2, b: 3, c: 1, d: 4 }),
      claim:
        'deepseek scores higher than haiku on nDCG@10 on 2 of 4 tests, lower on 1 and the same on 1',
    },
    {
      // mteb's view counted a move under 0.0005 as a tie; a move of 1/10000
      // is a move here, as in TestsMoved.
      name: 'a move smaller than the printed digits counts as a move',
      baseline: { a: [new Ratio(5000, 10000)] },
      change: { a: [new Ratio(5001, 10000)] },
      claim:
        'deepseek scores higher than haiku on nDCG@10 on 1 of 1 test, lower on 0 and the same on 0',
    },
    {
      name: 'tests without a value in both runs are counted apart, not as the same',
      baseline: {
        ...eighths({ a: 1 }),
        b: [new Ratio(0, 0)],
        c: [new Ratio(0, 0)],
      },
      change: eighths({ a: 1, b: 2, c: 3 }),
      claim:
        'deepseek scores higher than haiku on nDCG@10 on 0 of 1 test, lower on 0 and the same on 1; 2 tests have no value in both runs',
    },
    {
      name: 'thousands of tests are counted with a thousands separator',
      baseline: {
        ...eighths(
          Object.fromEntries<number>([
            ...Array.from({ length: 1100 }, (_, at) => [`up${at}`, 1] as const),
            ...Array.from(
              { length: 1050 },
              (_, at) => [`down${at}`, 2] as const,
            ),
            ...Array.from(
              { length: 1010 },
              (_, at) => [`same${at}`, 3] as const,
            ),
          ]),
        ),
        ...Object.fromEntries(
          Array.from({ length: 1001 }, (_, at) => [
            `none${at}`,
            [new Ratio(0, 0)],
          ]),
        ),
      },
      change: eighths(
        Object.fromEntries<number>([
          ...Array.from({ length: 1100 }, (_, at) => [`up${at}`, 2] as const),
          ...Array.from({ length: 1050 }, (_, at) => [`down${at}`, 1] as const),
          ...Array.from({ length: 1010 }, (_, at) => [`same${at}`, 3] as const),
          ...Array.from({ length: 1001 }, (_, at) => [`none${at}`, 1] as const),
        ]),
      ),
      claim:
        'deepseek scores higher than haiku on nDCG@10 on 1,100 of 3,160 tests, lower on 1,050 and the same on 1,010; 1,001 tests have no value in both runs',
    },
    {
      name: 'no test with a value in both runs',
      baseline: { a: [new Ratio(0, 0)] },
      change: eighths({ a: 1 }),
      claim: 'No test has a value of nDCG@10 in both runs',
    },
  ],
  ({ name, baseline, change, claim }) =>
    test(`the claim: ${name}`, () => {
      const section = new TestScores(pairOf(baseline, change), {
        score: 'nDCG@10',
      });

      assert.equal(section.claim, claim);
    }),
);

void test.each(
  [
    {
      name: 'neither run gives',
      pair: pairOf(eighths({ a: 1 }), eighths({ a: 2 })),
      score: 'ndcg',
    },
    {
      name: 'the change does not give',
      pair: new RunPair(
        new RunLog(
          {
            id: 'eval-1',
            label: 'haiku',
            createdAt: new Date(Date.UTC(2026, 0, 1)),
          },
          [sample('a', { 'R@10': new Ratio(1, 2) })],
        ),
        log('deepseek', eighths({ a: 1 })),
      ),
      score: 'R@10',
    },
  ],
  ({ name, pair, score }) =>
    test(`a score that ${name} is an Error, as Experiment#total throws`, () => {
      assert.throws(() => new TestScores(pair, { score }), {
        name: 'Error',
        message: `No scorecard of the experiment gave a ratio named "${score}"`,
      });
    }),
);
