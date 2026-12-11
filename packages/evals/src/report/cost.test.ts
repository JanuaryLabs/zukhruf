import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  type Call,
  type ModelCall,
  RunLog,
  type Sample,
  Table,
  type Usage,
  type Weighted,
} from '../index.ts';
import { render } from '../testing/render.ts';
import { Cost } from './index.ts';

const info = {
  id: 'eval-1',
  label: 'model',
  createdAt: new Date(0),
};

type Called = Sample<string, Weighted> & { readonly call: ModelCall };

// One answered sample of a test, with the model call that gave its answer,
// new or replayed, and the usage of the call that first gave it.
const sample = (
  testId: string,
  options: { readonly replayed?: boolean; readonly usage?: Usage } = {},
): Called => ({
  test: testId,
  epoch: 0,
  case: { weight: 1 },
  scorecard: { ratios: new Map() },
  metadata: {},
  call: {
    ...(options.replayed === true
      ? { replayed: true }
      : { replayed: false, latencyMs: 1000 }),
    requestModel: 'claude-haiku-5-5',
    responseModel: undefined,
    usage: options.usage,
  },
  outcome: 'answered',
  answer: 'an answer',
});

const section = (samples: Called[]) => new Cost(new RunLog(info, samples));

// The text of each row of the section's table, by its label.
const rows = (samples: Called[]) => {
  const [table] = section(samples).primitives;
  assert.ok(table instanceof Table);
  return Object.fromEntries(
    table.rows.map(([label, ...cells]) => [
      label?.text,
      cells.map(({ text }) => text),
    ]),
  );
};

test('the table has a row for each number, with a column for the answers and one for the new calls, all neutral', () => {
  const [table] = section([sample('a')]).primitives;
  assert.ok(table instanceof Table);

  assert.deepEqual(
    {
      columns: table.columns,
      labels: table.rows.map(([label]) => label?.text),
      tones: new Set(table.rows.flat().map(({ tone }) => tone)),
    },
    {
      columns: ['', 'answers', 'new calls'],
      labels: [
        'samples',
        'input tokens',
        'output tokens',
        'cached input tokens',
        'cost',
      ],
      tones: new Set(['neutral']),
    },
  );
});

void test.each(
  [
    {
      name: 'every call has usage, a replay counted in the answers only',
      samples: [
        sample('a', {
          usage: {
            input: 1000,
            output: 200,
            cachedInput: 300,
            cost: undefined,
          },
        }),
        sample('b', {
          replayed: true,
          usage: { input: 12000, output: 50, cachedInput: 7, cost: undefined },
        }),
      ],
      expected: {
        samples: ['2', '1'],
        input: ['13,000', '1,000'],
        output: ['250', '200'],
        cached: ['307', '300'],
      },
    },
    {
      name: 'only some calls have usage, so each sum names the calls it covers',
      samples: [
        sample('a', {
          usage: {
            input: 1000,
            output: 200,
            cachedInput: 300,
            cost: undefined,
          },
        }),
        sample('b', {
          replayed: true,
          usage: { input: 12000, output: 50, cachedInput: 7, cost: undefined },
        }),
        sample('c'),
        sample('d', { replayed: true }),
      ],
      expected: {
        samples: ['4', '2'],
        input: ['13,000 (2 of 4 calls)', '1,000 (1 of 2 calls)'],
        output: ['250 (2 of 4 calls)', '200 (1 of 2 calls)'],
        cached: ['307 (2 of 4 calls)', '300 (1 of 2 calls)'],
      },
    },
    {
      name: 'no call has usage',
      samples: [sample('a'), sample('b', { replayed: true })],
      expected: {
        samples: ['2', '1'],
        input: ['—', '—'],
        output: ['—', '—'],
        cached: ['—', '—'],
      },
    },
    {
      name: 'every answer was replayed, so the new calls used no tokens',
      samples: [
        sample('a', {
          replayed: true,
          usage: { input: 10, output: 2, cachedInput: 1, cost: undefined },
        }),
      ],
      expected: {
        samples: ['1', '0'],
        input: ['10', '0'],
        output: ['2', '0'],
        cached: ['1', '0'],
      },
    },
  ] satisfies {
    name: string;
    samples: Called[];
    expected: Record<'samples' | 'input' | 'output' | 'cached', string[]>;
  }[],
  ({ name, samples, expected }) =>
    test(`the samples and token rows when ${name}`, () => {
      const table = rows(samples);

      assert.deepEqual(
        {
          samples: table.samples,
          input: table['input tokens'],
          output: table['output tokens'],
          cached: table['cached input tokens'],
        },
        expected,
      );
    }),
);

void test.each(
  [
    {
      name: 'the answers cost every sample with a cost, and the run spent its new calls',
      samples: [
        sample('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.25 },
        }),
        sample('b', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 1.25 },
        }),
      ],
      cost: ['$1.50', '$0.25'],
    },
    {
      name: 'only some calls have a cost, so each sum names the calls it covers',
      samples: [
        sample('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
        }),
        sample('b', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: undefined },
        }),
        sample('c'),
      ],
      cost: ['$0.50 (1 of 3 calls)', '$0.50 (1 of 3 calls)'],
    },
    {
      name: 'every answer was replayed, so the new calls cost nothing',
      samples: [
        sample('a', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 1 },
        }),
      ],
      cost: ['$1.00', '$0.00'],
    },
    {
      name: 'no sample has a cost',
      samples: [
        sample('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: undefined },
        }),
        sample('b'),
      ],
      cost: ['—', '—'],
    },
    {
      name: 'only a replay has a cost',
      samples: [
        sample('a'),
        sample('b', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.01234 },
        }),
      ],
      cost: ['$0.0123 (1 of 2 calls)', '—'],
    },
    {
      name: 'a cost of thousands of dollars',
      samples: [
        sample('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 1234.5 },
        }),
      ],
      cost: ['$1,234.50', '$1,234.50'],
    },
  ] satisfies {
    name: string;
    samples: Called[];
    cost: string[];
  }[],
  ({ name, samples, cost }) =>
    test(`the cost row when ${name}`, () => {
      assert.deepEqual(rows(samples).cost, cost);
    }),
);

void test.each(
  [
    {
      name: 'some answers were new calls with a cost',
      samples: [
        sample('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
        }),
        sample('b', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.25 },
        }),
        sample('c', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 9 },
        }),
      ],
      claim: '2 of 3 answers were new calls, which spent $0.75',
    },
    {
      name: 'one of many answers was a new call',
      samples: [
        sample('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.01 },
        }),
        sample('b', { replayed: true }),
      ],
      claim: '1 of 2 answers was a new call, which spent $0.01',
    },
    {
      name: 'only some new calls have a known price',
      samples: [
        sample('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
        }),
        sample('b', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: undefined },
        }),
        sample('c'),
        sample('d', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 9 },
        }),
      ],
      claim:
        '3 of 4 answers were new calls, which spent $0.50 on the 1 of 3 new calls with a known price',
    },
    {
      name: 'the one answer was a new call with no cost',
      samples: [sample('a')],
      claim:
        '1 of 1 answer was a new call, at a price that the run does not know',
    },
    {
      name: 'only a replay has a cost',
      samples: [
        sample('a'),
        sample('b', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
        }),
      ],
      claim:
        '1 of 2 answers was a new call, at a price that the run does not know',
    },
    {
      name: 'every answer was replayed',
      samples: [
        sample('a', { replayed: true }),
        sample('b', { replayed: true }),
      ],
      claim: 'All 2 answers were replayed, so the run spent nothing',
    },
    {
      name: 'the one answer was replayed',
      samples: [sample('a', { replayed: true })],
      claim: 'The one answer was replayed, so the run spent nothing',
    },
    {
      name: 'thousands of new calls, only some with a known price',
      samples: [
        ...Array.from({ length: 1001 }, (_, at) =>
          sample(`priced-${at}`, {
            usage: { input: 1, output: 1, cachedInput: 0, cost: 0.25 },
          }),
        ),
        ...Array.from({ length: 199 }, (_, at) => sample(`unpriced-${at}`)),
        sample('replayed', { replayed: true }),
      ],
      claim:
        '1,200 of 1,201 answers were new calls, which spent $250.25 on the 1,001 of 1,200 new calls with a known price',
    },
    {
      name: 'thousands of answers were replayed',
      samples: Array.from({ length: 1200 }, (_, at) =>
        sample(`replayed-${at}`, { replayed: true }),
      ),
      claim: 'All 1,200 answers were replayed, so the run spent nothing',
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

test('a Cost section of a log with no samples is a RangeError', () => {
  assert.throws(() => section([]), {
    name: 'RangeError',
    message: 'A Cost section needs a sample to show',
  });
});

void test.each(
  [
    {
      name: 'with new calls',
      samples: [
        sample('a', {
          usage: { input: 10, output: 2, cachedInput: 0, cost: undefined },
        }),
        sample('b', { replayed: true }),
      ],
    },
    {
      name: 'with every answer replayed',
      samples: [sample('a', { replayed: true })],
    },
  ] satisfies { name: string; samples: Called[] }[],
  ({ name, samples }) =>
    test(`a Cost section ${name} renders as HTML and Markdown with its claim and with no NaN`, () => {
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

test('the types refuse a log whose samples have no call, or a call of no model', () => {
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

  // @ts-expect-error A sample with no call has no cost.
  const withoutCall = () => new Cost(new RunLog(info, [core]));
  // @ts-expect-error A call of no model has no usage.
  const withoutModel = () => new Cost(new RunLog(info, [{ ...core, call }]));

  // The claims of this test are the two errors that the type checker must
  // give.
  assert.deepEqual(
    [typeof withoutCall, typeof withoutModel],
    ['function', 'function'],
  );
});
