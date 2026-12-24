import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { Linear, PercentileInterval } from '@zukhruf/statistics';

import {
  Bootstrap,
  Ratio,
  RunLog,
  type Sample,
  Table,
  type Weighted,
} from '../index.ts';
import { render } from '../testing/render.ts';
import { sample } from '../testing/sample.ts';
import { type Score, type Slice, Slices } from './index.ts';

const info = {
  id: 'eval-1',
  label: 'model',
  createdAt: new Date(0),
};

const page: Slice<string, Weighted> = {
  name: 'page',
  key: (sample) => String(sample.metadata.page),
};
const length: Slice<string, Weighted> = {
  name: 'length',
  key: (sample) => String(sample.metadata.length),
};

// A bootstrap of one resample that draws the first test: on a key of one
// test, the interval is the value of that test.
const firstTest = () =>
  new Bootstrap({
    nResamples: 1,
    randomIndex: () => 0,
    interval: new PercentileInterval({ low: 0, high: 1, method: new Linear() }),
  });

const tables = (slices: Slices<string, Weighted>) =>
  slices.primitives.map((primitive) => {
    assert.ok(primitive instanceof Table);
    return {
      columns: primitive.columns,
      rows: primitive.rows.map((cells) => cells.map(({ text }) => text)),
    };
  });

test('each score cell is Experiment#total and Bootstrap.interval on the samples of its key', () => {
  const log = new RunLog(info, [
    sample(
      'a',
      { recall: new Ratio(9, 10), precision: new Ratio(2, 3) },
      { metadata: { page: 'offers', length: '1' } },
    ),
    sample(
      'b',
      { recall: new Ratio(1, 4), precision: new Ratio(1, 1) },
      { metadata: { page: 'empty', length: '1' } },
    ),
    sample(
      'c',
      { recall: new Ratio(3, 5), precision: new Ratio(0, 2) },
      { metadata: { page: 'offers', length: '1' } },
    ),
    sample(
      'd',
      { recall: new Ratio(4, 4), precision: new Ratio(3, 4) },
      { metadata: { page: 'offers', length: '1' } },
    ),
    sample(
      'e',
      { recall: new Ratio(0, 2), precision: new Ratio(1, 2) },
      { metadata: { page: 'empty', length: '1' } },
    ),
  ]);
  const bootstrap = (seed: number) => {
    const generator = defaultRng(seed);
    return new Bootstrap({
      nResamples: 200,
      randomIndex: (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
      interval: new PercentileInterval({
        low: 0.025,
        high: 0.975,
        method: new Linear(),
      }),
    });
  };
  // The section draws in the order of its cells: each key in its order, each
  // score in its order.
  const expected = bootstrap(7);
  const cells = (key: string) => {
    const experiment = new RunLog(
      info,
      log.samples.filter((sample) => sample.metadata.page === key),
    ).experiment();
    return ['recall', 'precision'].map((name) => {
      const interval = expected.interval(experiment, name);
      const value = experiment.total(name).value;
      return `${value.toFixed(3)} [${String(interval?.low.toFixed(3))}, ${String(interval?.high.toFixed(3))}]`;
    });
  };
  const empty = cells('empty');
  const offers = cells('offers');

  const slices = new Slices(log, {
    scores: [
      { name: 'recall', higherIsBetter: true },
      { name: 'precision', higherIsBetter: true },
    ],
    slices: [page],
    bootstrap: bootstrap(7),
  });

  assert.deepEqual(tables(slices), [
    {
      columns: ['page', 'tests', 'recall', 'precision'],
      rows: [
        ['empty', '2', ...empty],
        ['offers', '3', ...offers],
      ],
    },
  ]);
});

test('the keys of a slice sort as numbers, so 2 comes before 10', () => {
  const log = new RunLog(info, [
    sample(
      'a',
      { recall: new Ratio(1, 1) },
      { metadata: { page: 'offers', length: '10' } },
    ),
    sample(
      'b',
      { recall: new Ratio(1, 1) },
      { metadata: { page: 'offers', length: '2' } },
    ),
    sample(
      'c',
      { recall: new Ratio(1, 1) },
      { metadata: { page: 'offers', length: '1' } },
    ),
  ]);

  const slices = new Slices(log, {
    scores: [{ name: 'recall', higherIsBetter: true }],
    slices: [length],
    bootstrap: firstTest(),
  });

  assert.deepEqual(
    tables(slices).map(({ rows }) => rows.map(([key]) => key)),
    [['1', '2', '10']],
  );
});

test('the tests cell counts each test once, whatever its epochs, with a thousands separator', () => {
  const log = new RunLog(info, [
    sample(
      'a',
      { recall: new Ratio(9, 10) },
      { epoch: 0, metadata: { page: 'offers', length: '1' } },
    ),
    sample(
      'a',
      { recall: new Ratio(7, 10) },
      { epoch: 1, metadata: { page: 'offers', length: '1' } },
    ),
    ...Array.from({ length: 1200 }, (_, at) =>
      sample(
        `b${at}`,
        { recall: new Ratio(8, 10) },
        { metadata: { page: 'offers', length: '1' } },
      ),
    ),
  ]);

  const slices = new Slices(log, {
    scores: [{ name: 'recall', higherIsBetter: true }],
    slices: [page],
    bootstrap: firstTest(),
  });

  assert.deepEqual(
    tables(slices).map(({ rows }) => rows.map((row) => row.slice(0, 2))),
    [[['offers', '1,201']]],
  );
});

test('each slice has its own table, in the order of the slices, with neutral cells', () => {
  const log = new RunLog(info, [
    sample(
      'a',
      { recall: new Ratio(9, 10) },
      { metadata: { page: 'offers', length: '2' } },
    ),
    sample(
      'b',
      { recall: new Ratio(1, 10) },
      { metadata: { page: 'empty', length: '1' } },
    ),
  ]);

  const slices = new Slices(log, {
    scores: [{ name: 'recall', higherIsBetter: true }],
    slices: [length, page],
    bootstrap: firstTest(),
  });

  assert.deepEqual(
    {
      tables: tables(slices),
      tones: new Set(
        slices.primitives.flatMap((primitive) =>
          primitive instanceof Table
            ? primitive.rows.flat().map(({ tone }) => tone)
            : [],
        ),
      ),
    },
    {
      tables: [
        {
          columns: ['length', 'tests', 'recall'],
          rows: [
            ['1', '1', '0.100 [0.100, 0.100]'],
            ['2', '1', '0.900 [0.900, 0.900]'],
          ],
        },
        {
          columns: ['page', 'tests', 'recall'],
          rows: [
            ['empty', '1', '0.100 [0.100, 0.100]'],
            ['offers', '1', '0.900 [0.900, 0.900]'],
          ],
        },
      ],
      tones: new Set(['neutral']),
    },
  );
});

void test.each(
  [
    {
      name: 'a score that is better higher names its lowest key',
      score: { name: 'recall', higherIsBetter: true },
      samples: [
        sample(
          'a',
          { recall: new Ratio(9, 10) },
          { metadata: { page: 'offers', length: '2' } },
        ),
        sample(
          'b',
          { recall: new Ratio(2, 10) },
          { metadata: { page: 'offers', length: '1' } },
        ),
        sample(
          'c',
          { recall: new Ratio(6, 10) },
          { metadata: { page: 'empty', length: '1' } },
        ),
      ],
      claim:
        'recall is lowest on length = 1: 0.400 [0.200, 0.200] over 2 tests, against 0.567 over the run',
    },
    {
      name: 'a score that is better lower names its highest key',
      score: { name: 'cost', higherIsBetter: false },
      samples: [
        sample(
          'a',
          { cost: new Ratio(9, 10) },
          { metadata: { page: 'offers', length: '2' } },
        ),
        sample(
          'b',
          { cost: new Ratio(3, 10) },
          { metadata: { page: 'offers', length: '2' } },
        ),
        sample(
          'c',
          { cost: new Ratio(8, 10) },
          { metadata: { page: 'empty', length: '1' } },
        ),
        sample(
          'd',
          { cost: new Ratio(10, 10) },
          { metadata: { page: 'offers', length: '1' } },
        ),
      ],
      claim:
        'cost is highest on length = 1: 0.900 [0.800, 0.800] over 2 tests, against 0.750 over the run',
    },
    {
      name: 'a tie goes to the first key, in the order of the slices',
      score: { name: 'recall', higherIsBetter: true },
      samples: [
        sample(
          'a',
          { recall: new Ratio(9, 10) },
          { metadata: { page: 'offers', length: '2' } },
        ),
        sample(
          'b',
          { recall: new Ratio(1, 10) },
          { metadata: { page: 'empty', length: '1' } },
        ),
      ],
      claim:
        'recall is lowest on page = empty: 0.100 [0.100, 0.100] over 1 test, against 0.500 over the run',
    },
    {
      name: 'a tie in one slice goes to the first key in its order',
      score: { name: 'recall', higherIsBetter: true },
      samples: [
        sample(
          'a',
          { recall: new Ratio(5, 10) },
          { metadata: { page: 'offers', length: '1' } },
        ),
        sample(
          'b',
          { recall: new Ratio(5, 10) },
          { metadata: { page: 'empty', length: '1' } },
        ),
      ],
      claim:
        'recall is lowest on page = empty: 0.500 [0.500, 0.500] over 1 test, against 0.500 over the run',
    },
    {
      name: 'a key where no sample gives the score is passed over',
      score: { name: 'recall', higherIsBetter: true },
      samples: [
        sample(
          'a',
          { recall: new Ratio(9, 10) },
          { metadata: { page: 'offers', length: '2' } },
        ),
        sample('b', {}, { metadata: { page: 'empty', length: '1' } }),
        sample(
          'c',
          { recall: new Ratio(7, 10) },
          { metadata: { page: 'offers', length: '2' } },
        ),
      ],
      claim:
        'recall is lowest on page = offers: 0.800 [0.900, 0.900] over 2 tests, against 0.800 over the run',
    },
    {
      name: 'the worst key holds thousands of tests',
      score: { name: 'recall', higherIsBetter: true },
      samples: [
        sample(
          'a',
          { recall: new Ratio(9, 10) },
          { metadata: { page: 'offers', length: '2' } },
        ),
        ...Array.from({ length: 1200 }, (_, at) =>
          sample(
            `b${at}`,
            { recall: new Ratio(1, 10) },
            { metadata: { page: 'empty', length: '1' } },
          ),
        ),
      ],
      claim:
        'recall is lowest on page = empty: 0.100 [0.100, 0.100] over 1,200 tests, against 0.101 over the run',
    },
    {
      name: 'a run with no samples has no value on any key',
      score: { name: 'recall', higherIsBetter: true },
      samples: [],
      claim: 'recall has no value on any key of page and length',
    },
  ] satisfies {
    name: string;
    score: Score;
    samples: Sample<string, Weighted>[];
    claim: string;
  }[],
  ({ name, score, samples, claim }) =>
    test(`the claim: ${name}`, () => {
      const slices = new Slices(new RunLog(info, samples), {
        scores: [score],
        slices: [page, length],
        bootstrap: firstTest(),
      });

      assert.equal(slices.claim, claim);
    }),
);

test('a key where a score has no whole, such as recall on pages with no expected value, shows a dash, and the claim names the only key with a value', () => {
  const log = new RunLog(info, [
    sample(
      'a',
      { recall: new Ratio(8, 10) },
      { metadata: { page: 'offers', length: '1' } },
    ),
    sample(
      'b',
      { recall: new Ratio(0, 0) },
      { metadata: { page: 'empty', length: '1' } },
    ),
  ]);

  const slices = new Slices(log, {
    scores: [{ name: 'recall', higherIsBetter: true }],
    slices: [page],
    bootstrap: firstTest(),
  });

  assert.deepEqual(tables(slices)[0]?.rows, [
    ['empty', '1', '—'],
    ['offers', '1', '0.800 [0.800, 0.800]'],
  ]);
  assert.equal(
    slices.claim,
    'recall has a value only on page = offers: 0.800 [0.800, 0.800] over 1 test',
  );
});

test('the claim reads the first score only', () => {
  const log = new RunLog(info, [
    sample(
      'a',
      { recall: new Ratio(9, 10), cost: new Ratio(1, 10) },
      { metadata: { page: 'offers', length: '1' } },
    ),
    sample(
      'b',
      { recall: new Ratio(1, 10), cost: new Ratio(9, 10) },
      { metadata: { page: 'empty', length: '1' } },
    ),
  ]);

  const slices = new Slices(log, {
    scores: [
      { name: 'cost', higherIsBetter: true },
      { name: 'recall', higherIsBetter: true },
    ],
    slices: [page],
    bootstrap: firstTest(),
  });

  assert.match(slices.claim, /^cost is lowest on page = offers: /);
});

test('a score that no sample of the run gives is an error, not a column of dashes', () => {
  const log = new RunLog(info, [
    sample(
      'a',
      { recall: new Ratio(1, 1) },
      { metadata: { page: 'offers', length: '1' } },
    ),
  ]);

  assert.throws(
    () =>
      new Slices(log, {
        scores: [
          { name: 'recall', higherIsBetter: true },
          { name: 'recal', higherIsBetter: true },
        ],
        slices: [page],
        bootstrap: firstTest(),
      }),
    { message: 'No scorecard of the experiment gave a ratio named "recal"' },
  );
});

void test.each(
  [
    {
      name: 'no scores',
      scores: [],
      slices: [page],
      message: 'A Slices section needs a score to show',
    },
    {
      name: 'no slices',
      scores: [{ name: 'recall', higherIsBetter: true }],
      slices: [],
      message: 'A Slices section needs a slice to show',
    },
  ] satisfies {
    name: string;
    scores: Score[];
    slices: Slice<string, Weighted>[];
    message: string;
  }[],
  ({ name, scores, slices, message }) =>
    test(`a Slices section with ${name} is a RangeError`, () => {
      assert.throws(
        () =>
          new Slices(
            new RunLog(info, [
              sample(
                'a',
                { recall: new Ratio(1, 1) },
                { metadata: { page: 'offers', length: '1' } },
              ),
            ]),
            { scores, slices, bootstrap: firstTest() },
          ),
        { name: 'RangeError', message },
      );
    }),
);

test('a Slices section with a key where no sample gives the score renders as HTML and Markdown with its claim and with no NaN', () => {
  const slices = new Slices(
    new RunLog(info, [
      sample(
        'a',
        { recall: new Ratio(9, 10) },
        { metadata: { page: 'offers', length: '1' } },
      ),
      sample('b', {}, { metadata: { page: 'empty', length: '1' } }),
    ]),
    {
      scores: [{ name: 'recall', higherIsBetter: true }],
      slices: [page],
      bootstrap: firstTest(),
    },
  );
  const { html, markdown, heading } = render(slices);

  assert.deepEqual(
    {
      claim: slices.claim,
      html: { claim: html.includes(slices.claim), nan: html.includes('NaN') },
      markdown: { heading, nan: markdown.includes('NaN') },
      empty: tables(slices)[0]?.rows[0],
    },
    {
      claim:
        'recall has a value only on page = offers: 0.900 [0.900, 0.900] over 1 test',
      html: { claim: true, nan: false },
      markdown: { heading: slices.claim, nan: false },
      empty: ['empty', '1', '—'],
    },
  );
});

test('a cell whose interval comes from fewer resamples than the bootstrap drew says how many it kept', () => {
  const log = new RunLog(info, [
    sample(
      'a',
      { recall: new Ratio(1, 2) },
      { metadata: { page: 'offers', length: '1' } },
    ),
    // No whole for recall: a resample of offers that draws only b has no
    // value.
    sample(
      'b',
      { recall: new Ratio(0, 0) },
      { metadata: { page: 'offers', length: '1' } },
    ),
    sample(
      'c',
      { recall: new Ratio(3, 4) },
      { metadata: { page: 'other', length: '1' } },
    ),
    sample(
      'd',
      { recall: new Ratio(1, 1) },
      { metadata: { page: 'other', length: '1' } },
    ),
  ]);
  const seeded = () => {
    const generator = defaultRng(7);
    return new Bootstrap({
      nResamples: 200,
      randomIndex: (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
      interval: new PercentileInterval({
        low: 0.025,
        high: 0.975,
        method: new Linear(),
      }),
    });
  };
  // The section draws offers, then other.
  const expected = seeded();
  const [offers, other] = ['offers', 'other'].map((key) => {
    const experiment = new RunLog(
      info,
      log.samples.filter((sample) => sample.metadata.page === key),
    ).experiment();
    const interval = expected.interval(experiment, 'recall');
    assert.ok(interval);
    return {
      value: experiment.total('recall').value.toFixed(3),
      low: interval.low.toFixed(3),
      high: interval.high.toFixed(3),
      resamples: interval.resamples,
    };
  });
  assert.ok(offers);
  assert.ok(other);

  const slices = new Slices(log, {
    scores: [{ name: 'recall', higherIsBetter: true }],
    slices: [page],
    bootstrap: seeded(),
  });

  assert.deepEqual(tables(slices), [
    {
      columns: ['page', 'tests', 'recall'],
      rows: [
        [
          'offers',
          '2',
          `${offers.value} [${offers.low}, ${offers.high}] from ${offers.resamples} of 200 resamples`,
        ],
        ['other', '2', `${other.value} [${other.low}, ${other.high}]`],
      ],
    },
  ]);
});
