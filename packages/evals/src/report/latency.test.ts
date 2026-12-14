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

type Called = Sample<string, Weighted> & { readonly call: Call };
type Logged = RunLog<string, Weighted, { readonly call: Call }>;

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

// A run of the given samples, by its label.
const run = (label: string, samples: Called[]): Logged =>
  new RunLog({ id: `eval-${label}`, label, createdAt: new Date(0) }, samples);

const section = (samples: Called[]) => new Latency([run('model', samples)]);

// The one row of the section's table of one run, by its column.
const row = (samples: Called[]) => {
  const [table] = section(samples).primitives;
  assert.ok(table instanceof Table);
  const [cells = []] = table.rows;
  return Object.fromEntries(
    table.columns.map((column, index) => [column, cells[index]?.text]),
  );
};

test('the table has a row for each run, in the order given, with its label, answers, new calls and the p50, p95 and p99 latency, all neutral', () => {
  const [table] = new Latency([
    run('qwen3-embedding', [sample('a', 2000)]),
    run('bge-small', [sample('a', 1000)]),
  ]).primitives;
  assert.ok(table instanceof Table);

  assert.deepEqual(
    {
      columns: table.columns,
      rows: table.rows.map((cells) => cells.map(({ text }) => text)),
      tones: new Set(table.rows.flat().map(({ tone }) => tone)),
    },
    {
      columns: [
        'run',
        'answers',
        'new calls',
        'latency p50',
        'latency p95',
        'latency p99',
      ],
      rows: [
        ['qwen3-embedding', '1', '1', '2.00 s', '2.00 s', '2.00 s'],
        ['bge-small', '1', '1', '1.00 s', '1.00 s', '1.00 s'],
      ],
      tones: new Set(['neutral']),
    },
  );
});

test('the latency is the Linear p50, p95 and p99 of the new calls in seconds, and a replay is left out', () => {
  // Sorted, 400, 1000, 1200, 3000, 5000: the median is the value at index 2;
  // the 95th percentile is at 3.8, 3000 + 0.8 × 2000 = 4600, and the 99th at
  // 3.96, 3000 + 0.96 × 2000 = 4920, as numpy.percentile gives.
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
    run: 'model',
    answers: '7',
    'new calls': '5',
    'latency p50': '1.20 s',
    'latency p95': '4.60 s',
    'latency p99': '4.92 s',
  });
});

test('the percentiles of twenty calls fall between two calls, as numpy.percentile places them', () => {
  // 1000, 2000, …, 20000 ms: the median is at index 9.5, 10500; the 95th
  // percentile at 18.05, 19000 + 0.05 × 1000 = 19050; the 99th at 18.81,
  // 19000 + 0.81 × 1000 = 19810.
  const table = row(
    Array.from({ length: 20 }, (_, at) => sample(`q-${at}`, (at + 1) * 1000)),
  );

  assert.deepEqual(
    [table['latency p50'], table['latency p95'], table['latency p99']],
    ['10.50 s', '19.05 s', '19.81 s'],
  );
});

test('a latency shows in seconds with two decimals', () => {
  const table = row([sample('a', 1237)]);

  assert.equal(table['latency p50'], '1.24 s');
});

test('with no new call the latency is a dash', () => {
  const table = row([sample('a', 'replayed')]);

  assert.deepEqual(table, {
    run: 'model',
    answers: '1',
    'new calls': '0',
    'latency p50': '—',
    'latency p95': '—',
    'latency p99': '—',
  });
});

void test.each(
  [
    {
      name: 'some answers were new calls',
      samples: [sample('a', 1000), sample('b', 2000), sample('c', 'replayed')],
      claim:
        '2 of 3 answers were new calls; an answer took 1.50 s at the median, 1.95 s at the 95th percentile and 1.99 s at the 99th',
    },
    {
      name: 'one of many answers was a new call',
      samples: [sample('a', 1240), sample('b', 'replayed')],
      claim:
        '1 of 2 answers was a new call; an answer took 1.24 s at the median, 1.24 s at the 95th percentile and 1.24 s at the 99th',
    },
    {
      name: 'the one answer was a new call',
      samples: [sample('a', 800)],
      claim:
        '1 of 1 answer was a new call; an answer took 800 ms at the median, 800 ms at the 95th percentile and 800 ms at the 99th',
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
        '1,200 of 1,234 answers were new calls; an answer took 1.00 s at the median, 1.00 s at the 95th percentile and 1.00 s at the 99th',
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
    test(`the claim of one run when ${name}`, () => {
      assert.equal(section(samples).claim, claim);
    }),
);

void test.each(
  [
    {
      name: 'every run has new calls, in different times',
      logs: [
        run('qwen3-embedding', [sample('a', 2000), sample('b', 9000)]),
        run('bge-small', [sample('a', 1000), sample('b', 3000)]),
      ],
      // The medians are 5500 and 2000; the 99th percentiles 8930 and 2980.
      claim:
        'An answer took 2.00 s to 5.50 s at the median and 2.98 s to 8.93 s at the 99th percentile across all 2 runs',
    },
    {
      name: 'every run has new calls, in times that read the same',
      logs: [
        run('bge-small', [sample('a', 2000)]),
        run('qwen3-embedding', [sample('a', 2001)]),
      ],
      claim:
        'An answer took 2.00 s at the median and 2.00 s at the 99th percentile across all 2 runs',
    },
    {
      name: 'one of many runs was replayed in full',
      logs: [
        run('bge-small', [sample('a', 1000)]),
        run('embeddinggemma-2', [sample('a', 'replayed')]),
        run('qwen3-embedding', [sample('a', 3000)]),
      ],
      claim:
        'An answer took 1.00 s to 3.00 s at the median and 1.00 s to 3.00 s at the 99th percentile across 2 of 3 runs; 1 was replayed in full, so its latency cannot be read',
    },
    {
      name: 'many runs were replayed in full',
      logs: [
        run('bge-small', [sample('a', 'replayed')]),
        run('embeddinggemma-2', [sample('a', 1000)]),
        run('qwen3-embedding', [sample('a', 'replayed')]),
      ],
      claim:
        'An answer took 1.00 s at the median and 1.00 s at the 99th percentile across 1 of 3 runs; 2 were replayed in full, so their latency cannot be read',
    },
    {
      name: 'every run was replayed in full',
      logs: [
        run('bge-small', [sample('a', 'replayed')]),
        run('qwen3-embedding', [sample('a', 'replayed')]),
      ],
      claim: 'All 2 runs were replayed in full, so the latency cannot be read',
    },
    {
      name: 'thousands of runs have new calls',
      logs: Array.from({ length: 1200 }, (_, at) =>
        run(`run-${at}`, [sample('a', 1000)]),
      ),
      claim:
        'An answer took 1.00 s at the median and 1.00 s at the 99th percentile across all 1,200 runs',
    },
  ] satisfies {
    name: string;
    logs: Logged[];
    claim: string;
  }[],
  ({ name, logs: [first, ...rest], claim }) =>
    test(`the claim of many runs when ${name}`, () => {
      assert.ok(first !== undefined);
      assert.equal(new Latency([first, ...rest]).claim, claim);
    }),
);

test('a Latency section of a run with no samples is a RangeError', () => {
  assert.throws(
    () =>
      new Latency([run('bge-small', [sample('a', 1000)]), run('empty', [])]),
    {
      name: 'RangeError',
      message: 'A Latency section needs a sample of each run',
    },
  );
});

void test.each(
  [
    {
      name: 'with new calls',
      logs: [run('model', [sample('a', 1000), sample('b', 'replayed')])],
    },
    {
      name: 'with every answer replayed',
      logs: [run('model', [sample('a', 'replayed')])],
    },
    {
      name: 'of many runs, one replayed in full',
      logs: [
        run('bge-small', [sample('a', 1000)]),
        run('qwen3-embedding', [sample('a', 'replayed')]),
      ],
    },
  ] satisfies { name: string; logs: [Logged, ...Logged[]] }[],
  ({ name, logs }) =>
    test(`a Latency section ${name} renders as HTML and Markdown with its claim and with no NaN`, () => {
      const built = new Latency(logs);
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

test('the types refuse a log whose samples have no call and an empty list of runs, and take a log of calls or of model calls', () => {
  const info = { id: 'eval-1', label: 'model', createdAt: new Date(0) };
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
  const withoutCall = () => new Latency([new RunLog(info, [core])]);
  // @ts-expect-error A section of no run has nothing to show.
  const ofNoRun = () => new Latency([]);
  const ofCalls = new Latency([new RunLog(info, [{ ...core, call }])]);
  const ofModelCalls = new Latency([
    new RunLog(info, [{ ...core, call: modelCall, calls: [modelCall] }]),
  ]);

  // The first two claims of this test are the errors that the type checker
  // must give; a Latency of either log of calls builds and reads its latency.
  assert.deepEqual(
    [typeof withoutCall, typeof ofNoRun, ofCalls.claim, ofModelCalls.claim],
    [
      'function',
      'function',
      '1 of 1 answer was a new call; an answer took 1.00 s at the median, 1.00 s at the 95th percentile and 1.00 s at the 99th',
      '1 of 1 answer was a new call; an answer took 2.00 s at the median, 2.00 s at the 95th percentile and 2.00 s at the 99th',
    ],
  );
});
