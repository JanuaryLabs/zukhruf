import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Ratio, RunLog, RunPair, type Sample, Table } from '../index.ts';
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
const recallTest = (testId: string, part: number, whole: number) =>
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
  const log = new RunLog(info, [recallTest('a', 1, 2), recallTest('b', 0, 0)]);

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
  const log = new RunLog(info, [recallTest('a', 1, 1), recallTest('b', 2, 2)]);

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
    recallTest('heavy', 20, 30),
    recallTest('b', 12, 12),
    recallTest('c', 0, 6),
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
    recallTest('a', 1, 2),
    sample('a', 1, { recall: new Ratio(3, 4) }, { weight: 1, page: 'offers' }),
    recallTest('b', 1, 1),
    recallTest('c', 0, 2),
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
    recallTest('b', 2, 2),
    recallTest('c', 1, 2),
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
  const log = new RunLog(info, [recallTest('a', 1, 2)]);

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

// The runs of a pair, named as a host names its models.
const baselineInfo = { id: 'eval-b', label: 'haiku', createdAt: new Date(0) };
const changeInfo = { id: 'eval-c', label: 'deepseek', createdAt: new Date(1) };

const pairTable = (section: Influence<string, null>) => {
  const [first] = section.primitives;
  assert.ok(first instanceof Table);
  return first.rows.map((row) => row.map(({ text }) => text));
};

test('of a pair, the test shown is the one whose leaving out of both runs moves the difference most, and the claim names both runs', () => {
  // Arrange: recall's wholes are the labels', 50 values in both runs. heavy
  // holds 24 at 12/24 in both, m 20 at 10/20 in both, and f 6, at 0/6 in the
  // baseline and 6/6 in the change: the change leads by 6 of 50, all on f.
  const baseline = new RunLog(baselineInfo, [
    recallTest('heavy', 12, 24),
    recallTest('m', 10, 20),
    recallTest('f', 0, 6),
  ]);
  const change = new RunLog(changeInfo, [
    recallTest('heavy', 12, 24),
    recallTest('m', 10, 20),
    recallTest('f', 6, 6),
  ]);

  // Act
  const section = new Influence(new RunPair(baseline, change), {
    scores: recall,
    slices: page,
  });

  // Assert: without heavy the difference is 16/26 - 10/26 = +0.231, a move of
  // +0.111; without f it is 0.000, a move of -0.120.
  assert.deepEqual(pairTable(section), [
    ['recall', '+0.120', 'f', '12%', '0.000', '1.000', '0.000', '-0.120'],
  ]);
  assert.equal(
    section.claim,
    'Leaving out f (12% of the whole) moves the difference of deepseek over haiku on recall most, from +0.120 to 0.000',
  );
});

test('of a pair, the difference and the values come from the mean of the epochs, and a test with a whole in one run only moves it', () => {
  // Arrange: precision, whose wholes are the values each run states. In the
  // baseline a has two epochs, 1/2 and 3/4 (a unit of 2/3), b 0/2 and c 1/1:
  // 3 of 6. In the change a is 2/2, b states nothing (0/0) and c is 1/1: 3 of
  // 3. Without b the baseline is 3 of 4.
  const precisionTest = (
    testId: string,
    epoch: number,
    part: number,
    whole: number,
  ) =>
    sample(
      testId,
      epoch,
      { precision: new Ratio(part, whole) },
      { weight: 1, page: 'offers' },
    );
  const baseline = new RunLog(baselineInfo, [
    precisionTest('a', 0, 1, 2),
    precisionTest('a', 1, 3, 4),
    precisionTest('b', 0, 0, 2),
    precisionTest('c', 0, 1, 1),
  ]);
  const change = new RunLog(changeInfo, [
    precisionTest('a', 0, 2, 2),
    precisionTest('b', 0, 0, 0),
    precisionTest('c', 0, 1, 1),
  ]);

  // Act
  const section = new Influence(new RunPair(baseline, change), {
    scores: [{ name: 'precision', higherIsBetter: true }],
    slices: page,
  });

  // Assert
  assert.deepEqual(pairTable(section), [
    ['precision', '+0.500', 'b', '22.2%', '0.000', '—', '+0.250', '-0.250'],
  ]);
});

test('of a pair, a score whose bar is on a slice has a second row on the samples of that key in both runs', () => {
  // Arrange: on the empty page e the change states 8 wrong values, and the
  // baseline nothing, so over the run the change trails; on the pages with
  // offers it leads by 1 of 12, on o1.
  const scores: Score[] = [
    {
      name: 'precision',
      higherIsBetter: true,
      bar: { atLeast: 0.9, slice: ['page', 'offers'] },
    },
  ];
  const on = (testId: string, part: number, whole: number, kind: string) =>
    sample(
      testId,
      0,
      { precision: new Ratio(part, whole) },
      { weight: 1, page: kind },
    );
  const baseline = new RunLog(baselineInfo, [
    on('o1', 9, 10, 'offers'),
    on('o2', 1, 2, 'offers'),
    on('e', 0, 0, 'empty'),
  ]);
  const change = new RunLog(changeInfo, [
    on('o1', 10, 10, 'offers'),
    on('o2', 1, 2, 'offers'),
    on('e', 0, 8, 'empty'),
  ]);

  // Act
  const section = new Influence(new RunPair(baseline, change), {
    scores,
    slices: page,
  });

  // Assert
  assert.deepEqual(pairTable(section), [
    ['precision', '-0.283', 'e', '25%', '—', '0.000', '+0.083', '+0.367'],
    [
      'precision · page = offers',
      '+0.083',
      'o1',
      '83.3%',
      '0.900',
      '1.000',
      '0.000',
      '-0.083',
    ],
  ]);
});

test('a pair of no whole, or of one test with a whole in both runs, shows no test to leave out', () => {
  // Arrange: recall has no whole in either run; a second pair has one test
  // with a whole, a, and b with none.
  const empty = new RunPair(
    new RunLog(baselineInfo, [recallTest('a', 0, 0), recallTest('b', 0, 0)]),
    new RunLog(changeInfo, [recallTest('a', 0, 0), recallTest('b', 0, 0)]),
  );
  const single = new RunPair(
    new RunLog(baselineInfo, [recallTest('a', 1, 2), recallTest('b', 0, 0)]),
    new RunLog(changeInfo, [recallTest('a', 2, 2), recallTest('b', 0, 0)]),
  );

  // Act
  const none = new Influence(empty, { scores: recall, slices: page });
  const one = new Influence(single, { scores: recall, slices: page });

  // Assert
  assert.deepEqual(
    [pairTable(none), none.claim, pairTable(one), one.claim],
    [
      [['recall', '—', '—', '—', '—', '—', '—', '—']],
      'The difference of deepseek over haiku on recall has no value, so no test can be left out',
      [['recall', '+0.500', '—', '—', '—', '—', '—', '—']],
      'The difference of deepseek over haiku on recall has one test with a whole in both runs, so no test can be left out',
    ],
  );
});

test('a pair whose difference no test moves says so, in place of a move from a difference to itself', () => {
  // Arrange: both runs answer every test the same way.
  const tests = () => [recallTest('a', 1, 2), recallTest('b', 2, 4)];
  const pair = new RunPair(
    new RunLog(baselineInfo, tests()),
    new RunLog(changeInfo, tests()),
  );

  // Act
  const section = new Influence(pair, { scores: recall, slices: page });

  // Assert
  assert.equal(
    section.claim,
    'No test moves the difference of deepseek over haiku on recall when it is left out: it stays 0.000',
  );
});

test('of a pair, a score that one run never gives is an error, not a row of dashes', () => {
  // Arrange: the baseline gives recall and the change does not.
  const pair = new RunPair(
    new RunLog(baselineInfo, [recallTest('a', 1, 2)]),
    new RunLog(changeInfo, [
      sample(
        'a',
        0,
        { precision: new Ratio(1, 2) },
        { weight: 1, page: 'offers' },
      ),
    ]),
  );

  // Act and assert
  assert.throws(() => new Influence(pair, { scores: recall, slices: page }), {
    message: 'No scorecard of the run gave a ratio named "recall"',
  });
});

test('a bar on a key whose samples do not give the score shows no value there, not an error', () => {
  // Arrange: the one page with offers gives precision only, and the empty page
  // gives recall, whose bar reads the pages with offers.
  const scores: Score[] = [
    {
      name: 'recall',
      higherIsBetter: true,
      bar: { atLeast: 0.9, slice: ['page', 'offers'] },
    },
  ];
  const samples = () => [
    sample(
      'a',
      0,
      { precision: new Ratio(1, 2) },
      { weight: 1, page: 'offers' },
    ),
    sample('b', 0, { recall: new Ratio(1, 2) }, { weight: 1, page: 'empty' }),
  ];

  // Act
  const run = new Influence(new RunLog(info, samples()), {
    scores,
    slices: page,
  });
  const pair = new Influence(
    new RunPair(
      new RunLog(baselineInfo, samples()),
      new RunLog(changeInfo, samples()),
    ),
    { scores, slices: page },
  );

  // Assert
  assert.deepEqual(
    [table(run).rows, pairTable(pair)],
    [
      [
        ['recall', '0.500', '—', '—', '—', '—', '—'],
        ['recall · page = offers', '—', '—', '—', '—', '—', '—'],
      ],
      [
        ['recall', '0.000', '—', '—', '—', '—', '—', '—'],
        ['recall · page = offers', '—', '—', '—', '—', '—', '—', '—'],
      ],
    ],
  );
});
