import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  type Call,
  type ModelCall,
  RunLog,
  type Sample,
  Table,
  type Weighted,
} from '../index.ts';
import { render } from '../testing/render.ts';
import { Latency } from './index.ts';

const info = {
  id: 'eval-1',
  label: 'model',
  createdAt: new Date(0),
};

type Called = Sample<string, Weighted> & { readonly call: Call };

// One answered sample of a test, with the call that gave its answer: new,
// with the time it took, or replayed, with no time.
const sample = (testId: string, latencyMs: number | 'replayed'): Called => ({
  test: testId,
  epoch: 0,
  case: { weight: 1 },
  scorecard: { ratios: new Map() },
  metadata: {},
  call:
    latencyMs === 'replayed'
      ? { replayed: true }
      : { replayed: false, latencyMs },
  outcome: 'answered',
  answer: 'an answer',
});

const section = (samples: Called[]) => new Latency(new RunLog(info, samples));

// The one row of the section's table, by its column.
const row = (samples: Called[]) => {
  const [table] = section(samples).primitives;
  assert.ok(table instanceof Table);
  const [cells = []] = table.rows;
  return Object.fromEntries(
    table.columns.map((column, index) => [column, cells[index]?.text]),
  );
};

test('the table has one row with the answers, the new calls and the p50 and p90 latency, all neutral', () => {
  const [table] = section([sample('a', 1000)]).primitives;
  assert.ok(table instanceof Table);

  assert.deepEqual(
    {
      columns: table.columns,
      rows: table.rows.length,
      tones: new Set(table.rows.flat().map(({ tone }) => tone)),
    },
    {
      columns: ['answers', 'new calls', 'latency p50', 'latency p90'],
      rows: 1,
      tones: new Set(['neutral']),
    },
  );
});

test('the latency is the Linear p50 and p90 of the new calls in seconds, and a replay is left out', () => {
  // Sorted, 400, 1000, 1200, 3000, 5000: the median is the value at index 2,
  // and the 90th percentile is at 3.6, 3000 + 0.6 × 2000 = 4200, as
  // numpy.percentile gives.
  const table = row([
    sample('a', 3000),
    sample('b', 400),
    sample('c', 5000),
    sample('d', 1000),
    sample('e', 1200),
    sample('f', 'replayed'),
    sample('g', 'replayed'),
  ]);

  assert.deepEqual(table, {
    answers: '7',
    'new calls': '5',
    'latency p50': '1.20 s',
    'latency p90': '4.20 s',
  });
});

test('a latency shows in seconds with two decimals', () => {
  const table = row([sample('a', 1237)]);

  assert.equal(table['latency p50'], '1.24 s');
});

test('with no new call the latency is a dash', () => {
  const table = row([sample('a', 'replayed')]);

  assert.deepEqual(table, {
    answers: '1',
    'new calls': '0',
    'latency p50': '—',
    'latency p90': '—',
  });
});

void test.each(
  [
    {
      name: 'some answers were new calls',
      samples: [sample('a', 1000), sample('b', 2000), sample('c', 'replayed')],
      claim:
        '2 of 3 answers were new calls; an answer took 1.50 s at the median and 1.90 s at the 90th percentile',
    },
    {
      name: 'one of many answers was a new call',
      samples: [sample('a', 1240), sample('b', 'replayed')],
      claim:
        '1 of 2 answers was a new call; an answer took 1.24 s at the median and 1.24 s at the 90th percentile',
    },
    {
      name: 'the one answer was a new call',
      samples: [sample('a', 800)],
      claim:
        '1 of 1 answer was a new call; an answer took 0.80 s at the median and 0.80 s at the 90th percentile',
    },
    {
      name: 'every answer was replayed',
      samples: [sample('a', 'replayed'), sample('b', 'replayed')],
      claim: 'All 2 answers were replayed, so the latency cannot be read',
    },
    {
      name: 'the one answer was replayed',
      samples: [sample('a', 'replayed')],
      claim: 'The one answer was replayed, so the latency cannot be read',
    },
    {
      name: 'thousands of answers, most of them new calls',
      samples: [
        ...Array.from({ length: 1200 }, (_, at) => sample(`new-${at}`, 1000)),
        ...Array.from({ length: 34 }, (_, at) =>
          sample(`replayed-${at}`, 'replayed'),
        ),
      ],
      claim:
        '1,200 of 1,234 answers were new calls; an answer took 1.00 s at the median and 1.00 s at the 90th percentile',
    },
    {
      name: 'thousands of answers were replayed',
      samples: Array.from({ length: 1200 }, (_, at) =>
        sample(`replayed-${at}`, 'replayed'),
      ),
      claim: 'All 1,200 answers were replayed, so the latency cannot be read',
    },
  ] satisfies {
    name: string;
    samples: Called[];
    claim: string;
  }[],
  ({ name, samples, claim }) =>
    test(`the claim when ${name}`, () => {
      assert.equal(section(samples).claim, claim);
    }),
);

test('a Latency section of a log with no samples is a RangeError', () => {
  assert.throws(() => section([]), {
    name: 'RangeError',
    message: 'A Latency section needs a sample to show',
  });
});

void test.each(
  [
    {
      name: 'with new calls',
      samples: [sample('a', 1000), sample('b', 'replayed')],
    },
    {
      name: 'with every answer replayed',
      samples: [sample('a', 'replayed')],
    },
  ] satisfies { name: string; samples: Called[] }[],
  ({ name, samples }) =>
    test(`a Latency section ${name} renders as HTML and Markdown with its claim and with no NaN`, () => {
      const built = section(samples);
      const { html, markdown, heading } = render(built);

      assert.deepEqual(
        {
          html: {
            claim: html.includes(built.claim),
            nan: html.includes('NaN'),
          },
          markdown: { heading, nan: markdown.includes('NaN') },
        },
        {
          html: { claim: true, nan: false },
          markdown: { heading: built.claim, nan: false },
        },
      );
    }),
);

test('the types refuse a log whose samples have no call, and take a log of calls or of model calls', () => {
  const core: Sample<string, Weighted> = {
    test: 'a',
    epoch: 0,
    case: { weight: 1 },
    scorecard: { ratios: new Map() },
    metadata: {},
    outcome: 'answered',
    answer: 'an answer',
  };
  const call: Call = { replayed: false, latencyMs: 1000 };
  const modelCall: ModelCall = {
    replayed: false,
    latencyMs: 2000,
    requestModel: 'claude-haiku-5-5',
    responseModel: undefined,
    usage: undefined,
  };

  // @ts-expect-error A sample with no call has no latency.
  const withoutCall = () => new Latency(new RunLog(info, [core]));
  const ofCalls = new Latency(new RunLog(info, [{ ...core, call }]));
  const ofModelCalls = new Latency(
    new RunLog(info, [{ ...core, call: modelCall }]),
  );

  // The first claim of this test is the error that the type checker must
  // give; a Latency of either log of calls builds and reads its latency.
  assert.deepEqual(
    [typeof withoutCall, ofCalls.claim, ofModelCalls.claim],
    [
      'function',
      '1 of 1 answer was a new call; an answer took 1.00 s at the median and 1.00 s at the 90th percentile',
      '1 of 1 answer was a new call; an answer took 2.00 s at the median and 2.00 s at the 90th percentile',
    ],
  );
});
