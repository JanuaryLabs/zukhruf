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
import type { Calls } from '../scoring/run-log.ts';
import { render } from '../testing/render.ts';
import { Cost, Latency } from './index.ts';

const info = {
  id: 'eval-1',
  label: 'model',
  createdAt: new Date(0),
};

type Called = Sample<string, Weighted> & Calls<Call>;

// A model call, new or replayed, with the usage of the call that first made
// it.
const modelCall = (
  options: { readonly replayed?: boolean; readonly usage?: Usage } = {},
): ModelCall => ({
  ...(options.replayed === true
    ? { replayed: true }
    : { replayed: false, latencyMs: 1000 }),
  requestModel: 'claude-haiku-5-5',
  responseModel: undefined,
  usage: options.usage,
});

// One answered sample of a test, with its own call and the model calls that
// it made.
const sample = (testId: string, part: Calls<Call>): Called => ({
  test: testId,
  epoch: 0,
  case: { weight: 1 },
  scorecard: { ratios: new Map() },
  metadata: {},
  ...part,
  outcome: 'answered',
  answer: 'an answer',
});

// An answer of one model call, as in an LLM eval: its own call is that call.
const answer = (
  testId: string,
  options: { readonly replayed?: boolean; readonly usage?: Usage } = {},
) => {
  const made = modelCall(options);
  // Each side narrows the call, so a replay lists only itself.
  return sample(
    testId,
    made.replayed
      ? { call: made, calls: [made] }
      : { call: made, calls: [made] },
  );
};

// An answer of a system that took its own new call and made these model
// calls, such as a search with an embedder and a reranker.
const system = (testId: string, calls: readonly ModelCall[]) =>
  sample(testId, { call: { replayed: false, latencyMs: 1000 }, calls });

const section = (samples: Called[]) => new Cost([new RunLog(info, samples)]);

// The text of each cell of the one run's row, by its column.
const row = (samples: Called[]) => {
  const [table] = section(samples).primitives;
  assert.ok(table instanceof Table);
  const [cells] = table.rows;
  assert.ok(cells !== undefined);
  return Object.fromEntries(
    table.columns.map((column, at) => [column, cells[at]?.text]),
  );
};

test('the table has a row for each run, in the order given, with its calls, tokens, cost and spend, all neutral', () => {
  const [table] = new Cost([
    new RunLog({ ...info, label: 'bm25' }, [system('a', [])]),
    new RunLog({ ...info, label: 'bge-small' }, [answer('a')]),
  ]).primitives;
  assert.ok(table instanceof Table);

  assert.deepEqual(
    {
      columns: table.columns,
      labels: table.rows.map(([label]) => label?.text),
      tones: new Set(table.rows.flat().map(({ tone }) => tone)),
    },
    {
      columns: [
        'run',
        'answers',
        'model calls',
        'new calls',
        'input tokens',
        'output tokens',
        'cached input tokens',
        'cost',
        'spent',
      ],
      labels: ['bm25', 'bge-small'],
      tones: new Set(['neutral']),
    },
  );
});

void test.each(
  [
    {
      name: 'every call has usage, a replay counted in the tokens',
      samples: [
        answer('a', {
          usage: {
            input: 1000,
            output: 200,
            cachedInput: 300,
            cost: undefined,
          },
        }),
        answer('b', {
          replayed: true,
          usage: { input: 12000, output: 50, cachedInput: 7, cost: undefined },
        }),
      ],
      expected: {
        answers: '2',
        calls: '2',
        fresh: '1',
        input: '13,000',
        output: '250',
        cached: '307',
      },
    },
    {
      name: 'only some calls have usage, so each sum names the calls it covers',
      samples: [
        answer('a', {
          usage: {
            input: 1000,
            output: 200,
            cachedInput: 300,
            cost: undefined,
          },
        }),
        answer('b', {
          replayed: true,
          usage: { input: 12000, output: 50, cachedInput: 7, cost: undefined },
        }),
        answer('c'),
        answer('d', { replayed: true }),
      ],
      expected: {
        answers: '4',
        calls: '4',
        fresh: '2',
        input: '13,000 (2 of 4 calls)',
        output: '250 (2 of 4 calls)',
        cached: '307 (2 of 4 calls)',
      },
    },
    {
      name: 'no call has usage',
      samples: [answer('a'), answer('b', { replayed: true })],
      expected: {
        answers: '2',
        calls: '2',
        fresh: '1',
        input: '—',
        output: '—',
        cached: '—',
      },
    },
    {
      name: 'an answer made several model calls, some replayed',
      samples: [
        system('a', [
          modelCall({
            usage: { input: 40, output: 0, cachedInput: 0, cost: undefined },
          }),
          modelCall({
            replayed: true,
            usage: { input: 900, output: 5, cachedInput: 100, cost: undefined },
          }),
        ]),
        system('b', [
          modelCall({
            usage: { input: 60, output: 0, cachedInput: 0, cost: undefined },
          }),
        ]),
      ],
      expected: {
        answers: '2',
        calls: '3',
        fresh: '2',
        input: '1,000',
        output: '5',
        cached: '100',
      },
    },
    {
      name: 'no answer made a model call, so the run used no tokens',
      samples: [system('a', []), system('b', [])],
      expected: {
        answers: '2',
        calls: '0',
        fresh: '0',
        input: '0',
        output: '0',
        cached: '0',
      },
    },
  ] satisfies {
    name: string;
    samples: Called[];
    expected: Record<
      'answers' | 'calls' | 'fresh' | 'input' | 'output' | 'cached',
      string
    >;
  }[],
  ({ name, samples, expected }) =>
    test(`the counts and the tokens of a run when ${name}`, () => {
      const cells = row(samples);

      assert.deepEqual(
        {
          answers: cells['answers'],
          calls: cells['model calls'],
          fresh: cells['new calls'],
          input: cells['input tokens'],
          output: cells['output tokens'],
          cached: cells['cached input tokens'],
        },
        expected,
      );
    }),
);

void test.each(
  [
    {
      name: 'the cost sums every call with a cost, and the run spent its new calls',
      samples: [
        answer('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.25 },
        }),
        answer('b', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 1.25 },
        }),
      ],
      cost: ['$1.50', '$0.25'],
    },
    {
      name: 'only some calls have a cost, so each sum names the calls it covers',
      samples: [
        answer('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
        }),
        answer('b', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: undefined },
        }),
        answer('c'),
      ],
      cost: ['$0.50 (1 of 3 calls)', '$0.50 (1 of 3 calls)'],
    },
    {
      name: 'every call was replayed, so the run spent nothing',
      samples: [
        answer('a', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 1 },
        }),
      ],
      cost: ['$1.00', '$0.00'],
    },
    {
      name: 'no call has a cost',
      samples: [
        answer('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: undefined },
        }),
        answer('b'),
      ],
      cost: ['—', '—'],
    },
    {
      name: 'only a replay has a cost',
      samples: [
        answer('a'),
        answer('b', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.01234 },
        }),
      ],
      cost: ['$0.0123 (1 of 2 calls)', '—'],
    },
    {
      name: 'a cost of thousands of dollars',
      samples: [
        answer('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 1234.5 },
        }),
      ],
      cost: ['$1,234.50', '$1,234.50'],
    },
    {
      name: 'an answer made an embedder call and a replayed reranker call',
      samples: [
        system('a', [
          modelCall({
            usage: { input: 1, output: 0, cachedInput: 0, cost: 0.0002 },
          }),
          modelCall({
            replayed: true,
            usage: { input: 1, output: 0, cachedInput: 0, cost: 0.003 },
          }),
        ]),
      ],
      cost: ['$0.0032', '$0.0002'],
    },
    {
      name: 'no answer made a model call',
      samples: [system('a', [])],
      cost: ['$0.00', '$0.00'],
    },
  ] satisfies {
    name: string;
    samples: Called[];
    cost: string[];
  }[],
  ({ name, samples, cost }) =>
    test(`the cost and the spend of a run when ${name}`, () => {
      const cells = row(samples);

      assert.deepEqual([cells['cost'], cells['spent']], cost);
    }),
);

void test.each(
  [
    {
      name: 'some calls were new with a cost',
      samples: [
        answer('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
        }),
        answer('b', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.25 },
        }),
        answer('c', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 9 },
        }),
      ],
      claim: '2 of 3 model calls were new, which spent $0.75',
    },
    {
      name: 'one of many calls was new',
      samples: [
        answer('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.01 },
        }),
        answer('b', { replayed: true }),
      ],
      claim: '1 of 2 model calls was new, which spent $0.01',
    },
    {
      name: 'only some new calls have a known price',
      samples: [
        answer('a', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
        }),
        answer('b', {
          usage: { input: 1, output: 1, cachedInput: 0, cost: undefined },
        }),
        answer('c'),
        answer('d', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 9 },
        }),
      ],
      claim:
        '3 of 4 model calls were new, which spent $0.50 on the 1 of 3 new calls with a known price',
    },
    {
      name: 'the one call was new with no cost',
      samples: [answer('a')],
      claim: '1 of 1 model call was new, at a price that the run does not know',
    },
    {
      name: 'only a replay has a cost',
      samples: [
        answer('a'),
        answer('b', {
          replayed: true,
          usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
        }),
      ],
      claim:
        '1 of 2 model calls was new, at a price that the run does not know',
    },
    {
      name: 'every call was replayed',
      samples: [
        answer('a', { replayed: true }),
        answer('b', { replayed: true }),
      ],
      claim: 'All 2 model calls were replayed, so the run spent nothing',
    },
    {
      name: 'the one call was replayed',
      samples: [answer('a', { replayed: true })],
      claim: 'The one model call was replayed, so the run spent nothing',
    },
    {
      name: 'no answer made a model call',
      samples: [system('a', []), system('b', [])],
      claim: 'The run made no model call, so it spent nothing',
    },
    {
      name: 'one answer made two new calls',
      samples: [
        system('a', [
          modelCall({
            usage: { input: 1, output: 0, cachedInput: 0, cost: 0.0002 },
          }),
          modelCall({
            usage: { input: 1, output: 0, cachedInput: 0, cost: 0.003 },
          }),
        ]),
      ],
      claim: '2 of 2 model calls were new, which spent $0.0032',
    },
    {
      name: 'thousands of new calls, only some with a known price',
      samples: [
        ...Array.from({ length: 1001 }, (_, at) =>
          answer(`priced-${at}`, {
            usage: { input: 1, output: 1, cachedInput: 0, cost: 0.25 },
          }),
        ),
        ...Array.from({ length: 199 }, (_, at) => answer(`unpriced-${at}`)),
        answer('replayed', { replayed: true }),
      ],
      claim:
        '1,200 of 1,201 model calls were new, which spent $250.25 on the 1,001 of 1,200 new calls with a known price',
    },
    {
      name: 'thousands of calls were replayed',
      samples: Array.from({ length: 1200 }, (_, at) =>
        answer(`replayed-${at}`, { replayed: true }),
      ),
      claim: 'All 1,200 model calls were replayed, so the run spent nothing',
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
      name: 'some calls of the runs were new with a cost',
      runs: [
        [
          answer('a', {
            usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
          }),
        ],
        [
          answer('a', {
            usage: { input: 1, output: 1, cachedInput: 0, cost: 0.25 },
          }),
          answer('b', { replayed: true }),
        ],
      ],
      claim: '2 of 3 model calls were new across the 2 runs, which spent $0.75',
    },
    {
      name: 'only some new calls of the runs have a known price',
      runs: [
        [
          answer('a', {
            usage: { input: 1, output: 1, cachedInput: 0, cost: 0.5 },
          }),
        ],
        [answer('a')],
      ],
      claim:
        '2 of 2 model calls were new across the 2 runs, which spent $0.50 on the 1 of 2 new calls with a known price',
    },
    {
      name: 'no new call of the runs has a known price',
      runs: [[answer('a')], [answer('a'), answer('b')]],
      claim:
        '3 of 3 model calls were new across the 2 runs, at a price that the runs do not know',
    },
    {
      name: 'every call of the runs was replayed',
      runs: [
        [answer('a', { replayed: true })],
        [answer('a', { replayed: true })],
      ],
      claim: 'All 2 model calls were replayed, so the 2 runs spent nothing',
    },
    {
      name: 'the one call of the runs was replayed',
      runs: [[system('a', [])], [answer('a', { replayed: true })]],
      claim: 'The one model call was replayed, so the 2 runs spent nothing',
    },
    {
      name: 'no run made a model call',
      runs: [[system('a', [])], [system('a', [])], [system('a', [])]],
      claim: 'The 3 runs made no model call, so they spent nothing',
    },
  ] satisfies {
    name: string;
    runs: [Called[], ...Called[][]];
    claim: string;
  }[],
  ({ name, runs: [first, ...rest], claim }) =>
    test(`the claim of many runs when ${name}`, () => {
      const built = new Cost([
        new RunLog(info, first),
        ...rest.map((samples) => new RunLog(info, samples)),
      ]);

      assert.equal(built.claim, claim);
    }),
);

test('a Cost section with a run of no samples is a RangeError', () => {
  const none: Called[] = [];

  assert.throws(
    () => new Cost([new RunLog(info, [answer('a')]), new RunLog(info, none)]),
    {
      name: 'RangeError',
      message: 'A Cost section needs a sample of each run',
    },
  );
});

void test.each(
  [
    {
      name: 'with new calls',
      samples: [
        answer('a', {
          usage: { input: 10, output: 2, cachedInput: 0, cost: undefined },
        }),
        answer('b', { replayed: true }),
      ],
    },
    {
      name: 'with every call replayed',
      samples: [answer('a', { replayed: true })],
    },
    {
      name: 'with no model call',
      samples: [system('a', [])],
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

test('the types refuse a log whose samples have no model calls, calls of no model, no call of their own, an answer replayed whole that lists a new model call or an empty list of runs, and Latency reads the same log', () => {
  const core: Sample<string, Weighted> = {
    test: 'a',
    epoch: 0,
    case: { weight: 1 },
    scorecard: { ratios: new Map() },
    metadata: {},
    outcome: 'answered',
    answer: 'an answer',
  };
  const call = { replayed: false, latencyMs: 1000 } satisfies Call;
  const replay = { replayed: true } satisfies Call;
  const newCall = {
    ...call,
    requestModel: 'claude-haiku-5-5',
    responseModel: undefined,
    usage: undefined,
  } satisfies ModelCall;
  const replayedCall = {
    ...replay,
    requestModel: 'claude-haiku-5-5',
    responseModel: undefined,
    usage: undefined,
  } satisfies ModelCall;
  const log = new RunLog(info, [
    { ...core, call, calls: [newCall, replayedCall] },
    { ...core, test: 'b', call: replay, calls: [replayedCall] },
  ]);

  // @ts-expect-error A sample with no model calls has no cost.
  const withoutCalls = () => new Cost([new RunLog(info, [core])]);
  const ofOneCall = () =>
    // @ts-expect-error A sample whose own call is a model call lists no model calls.
    new Cost([new RunLog(info, [{ ...core, call: modelCall() }])]);
  const ofNoModel = () =>
    // @ts-expect-error A call of no model has no usage.
    new Cost([new RunLog(info, [{ ...core, call, calls: [call] }])]);
  const withoutOwnCall = () =>
    // @ts-expect-error A sample with no call of its own does not say whether it was replayed.
    new Cost([new RunLog(info, [{ ...core, calls: [newCall] }])]);
  const replayedWithNewCall = () =>
    // @ts-expect-error An answer replayed whole made no new model call.
    new Cost([new RunLog(info, [{ ...core, call: replay, calls: [newCall] }])]);
  // @ts-expect-error A section of no run has nothing to show.
  const ofNoRun = () => new Cost([]);

  // The first six claims of this test are the errors that the type checker
  // must give; Cost and Latency both read a log of a call and its model calls.
  assert.deepEqual(
    [
      typeof withoutCalls,
      typeof ofOneCall,
      typeof ofNoModel,
      typeof withoutOwnCall,
      typeof replayedWithNewCall,
      typeof ofNoRun,
      new Cost([log]).claim,
      new Latency([log]).claim,
    ],
    [
      'function',
      'function',
      'function',
      'function',
      'function',
      'function',
      '1 of 3 model calls was new, at a price that the run does not know',
      '1 of 2 answers was a new call; an answer took 1.00 s at the median, 1.00 s at the 95th percentile and 1.00 s at the 99th',
    ],
  );
});
