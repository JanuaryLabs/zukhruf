import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Ratio, RunLog, type Sample, Table } from '../index.ts';
import { Influence, type Score, type Slice } from './index.ts';

const info = { id: 'eval-1', label: 'model', createdAt: new Date(0) };

// One answered sample of a test in an epoch, with a ratio for each name, the
// weight of its case and the kind of its page.
const sample = (
  testId: string,
  epoch: number,
  ratios: Record<string, Ratio>,
  { weight, page }: { readonly weight: number; readonly page: string },
): Sample<string, null> => ({
  test: testId,
  epoch,
  weight,
  case: null,
  scorecard: { ratios: new Map(Object.entries(ratios)) },
  metadata: { page },
  latencyMs: 0,
  call: { replayed: false, usage: undefined },
  outcome: 'answered',
  answer: 'an answer',
});

// A test of one epoch on a page with offers, of weight 1, giving recall.
const recallOf = (testId: string, part: number, whole: number) =>
  sample(
    testId,
    0,
    { recall: new Ratio(part, whole) },
    { weight: 1, page: 'offers' },
  );

const recall: Score[] = [{ name: 'recall', higherIsBetter: true }];
const page: Slice<string, null>[] = [
  { name: 'page', key: ({ metadata }) => String(metadata.page) },
];

const table = (section: Influence<string, null>) => {
  const [first] = section.primitives;
  assert.ok(first instanceof Table);
  return {
    columns: first.columns,
    rows: first.rows.map((row) => row.map(({ text }) => text)),
  };
};

const columns = [
  'score',
  'value',
  'test',
  'share',
  'its value',
  'without it',
  'change',
];

test('a score with one test that has a whole shows no test to leave out', () => {
  // Arrange: b gives recall a ratio of no whole, so only a has one.
  const log = new RunLog(info, [recallOf('a', 1, 2), recallOf('b', 0, 0)]);

  // Act
  const section = new Influence(log, { scores: recall, slices: page });

  // Assert
  assert.deepEqual(table(section), {
    columns,
    rows: [['recall', '0.500', '—', '—', '—', '—', '—']],
  });
  assert.equal(
    section.claim,
    'recall has one test with a whole, so no test can be left out',
  );
});

test('a score of no whole, and a bar on a key that no sample has, show no value and no test to leave out', () => {
  // Arrange: every test gives recall a ratio of no whole, and no sample is on
  // a page with offers, where the bar reads it.
  const scores: Score[] = [
    {
      name: 'recall',
      higherIsBetter: true,
      bar: { atLeast: 0.9, slice: ['page', 'offers'] },
    },
  ];
  const log = new RunLog(info, [
    sample('a', 0, { recall: new Ratio(0, 0) }, { weight: 1, page: 'empty' }),
    sample('b', 0, { recall: new Ratio(0, 0) }, { weight: 1, page: 'empty' }),
  ]);

  // Act
  const section = new Influence(log, { scores, slices: page });

  // Assert
  assert.deepEqual(table(section).rows, [
    ['recall', '—', '—', '—', '—', '—', '—'],
    ['recall · page = offers', '—', '—', '—', '—', '—', '—'],
  ]);
  assert.equal(
    section.claim,
    'recall has no value, so no test can be left out',
  );
});

test('a score that no test moves says so, in place of a move from a value to itself', () => {
  // Arrange: every test gives recall 1, so leaving any out keeps 1.
  const log = new RunLog(info, [recallOf('a', 1, 1), recallOf('b', 2, 2)]);

  // Act
  const section = new Influence(log, { scores: recall, slices: page });

  // Assert
  assert.equal(
    section.claim,
    'No test moves recall when it is left out: it stays 1.000',
  );
});

test('the test shown is the one whose leaving out moves the score most, not the heaviest one', () => {
  // Arrange: recall is 32 of 48. heavy holds 30 of the 48 at 20/30, the value
  // of the run, so leaving it out moves nothing; b holds 12 at 12/12, and
  // leaving it out gives 20/36; c holds 6 at 0/6, and gives 32/42.
  const log = new RunLog(info, [
    recallOf('heavy', 20, 30),
    recallOf('b', 12, 12),
    recallOf('c', 0, 6),
  ]);

  // Act
  const section = new Influence(log, { scores: recall, slices: page });

  // Assert
  assert.deepEqual(table(section).rows, [
    ['recall', '0.667', 'b', '25%', '1.000', '0.556', '-0.111'],
  ]);
  assert.equal(
    section.claim,
    'Leaving out b (25% of the whole) moves recall most, from 0.667 to 0.556',
  );
});

test("a test's share and the value without it come from the mean of its epochs in the ratio of sums", () => {
  // Arrange: a has two epochs, 1/2 and 3/4, so its unit is 2/3; b is 1/1 and
  // c 0/2. Recall is 3 of 6; without c it is 3 of 4.
  const log = new RunLog(info, [
    recallOf('a', 1, 2),
    sample('a', 1, { recall: new Ratio(3, 4) }, { weight: 1, page: 'offers' }),
    recallOf('b', 1, 1),
    recallOf('c', 0, 2),
  ]);

  // Act
  const section = new Influence(log, { scores: recall, slices: page });

  // Assert
  assert.deepEqual(table(section).rows, [
    ['recall', '0.500', 'c', '33.3%', '0.000', '0.750', '+0.250'],
  ]);
});

test('each score has a row over the run, and a score whose bar is on a slice a second row on that key only', () => {
  // Arrange: precision is 10 of 30 over the run, where e, an empty page, holds
  // 18 of the whole at 0/18; on the pages with offers it is 10 of 12, where
  // o1 at 9/10 moves it most.
  const scores: Score[] = [
    { name: 'recall', higherIsBetter: true },
    {
      name: 'precision',
      higherIsBetter: true,
      bar: { atLeast: 0.9, slice: ['page', 'offers'] },
    },
  ];
  const log = new RunLog(info, [
    sample(
      'o1',
      0,
      { recall: new Ratio(9, 9), precision: new Ratio(9, 10) },
      { weight: 1, page: 'offers' },
    ),
    sample(
      'o2',
      0,
      { recall: new Ratio(1, 3), precision: new Ratio(1, 2) },
      { weight: 1, page: 'offers' },
    ),
    sample(
      'e',
      0,
      { recall: new Ratio(0, 0), precision: new Ratio(0, 18) },
      { weight: 1, page: 'empty' },
    ),
  ]);

  // Act
  const section = new Influence(log, { scores, slices: page });

  // Assert: the claim reads the first score over the run.
  assert.equal(
    section.claim,
    'Leaving out o1 (75% of the whole) moves recall most, from 0.833 to 0.333',
  );
  assert.deepEqual(table(section).rows, [
    ['recall', '0.833', 'o1', '75%', '1.000', '0.333', '-0.500'],
    ['precision', '0.333', 'e', '60%', '0.000', '0.833', '+0.500'],
    [
      'precision · page = offers',
      '0.833',
      'o1',
      '83.3%',
      '0.900',
      '0.500',
      '-0.333',
    ],
  ]);
});

test('the weight of a case counts in its share and in the value without it', () => {
  // Arrange: a weighs 3, so its unit is 0/6; recall is 3 of 10, and 3 of 4
  // without a.
  const log = new RunLog(info, [
    sample('a', 0, { recall: new Ratio(0, 2) }, { weight: 3, page: 'offers' }),
    recallOf('b', 2, 2),
    recallOf('c', 1, 2),
  ]);

  // Act
  const section = new Influence(log, { scores: recall, slices: page });

  // Assert
  assert.deepEqual(table(section).rows, [
    ['recall', '0.300', 'a', '60%', '0.000', '0.750', '+0.450'],
  ]);
});

test('a score that no sample of the run gives is an error, not a row of dashes', () => {
  // Arrange
  const log = new RunLog(info, [recallOf('a', 1, 2)]);

  // Act and assert
  assert.throws(
    () =>
      new Influence(log, {
        scores: [{ name: 'recal', higherIsBetter: true }],
        slices: page,
      }),
    { message: 'No scorecard of the run gave a ratio named "recal"' },
  );
});
