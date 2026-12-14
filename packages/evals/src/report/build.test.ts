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
import { Build } from './index.ts';

type Built = RunLog<string, Weighted, unknown, { readonly build: Call }>;

// A run of one answered sample, by its label, that built its index in the
// given time or reused it.
const run = (label: string, buildMs: number | 'reused'): Built =>
  new RunLog(
    {
      id: `eval-${label}`,
      label,
      createdAt: new Date(0),
      build:
        buildMs === 'reused'
          ? { replayed: true }
          : { replayed: false, latencyMs: buildMs },
    },
    [
      {
        test: 'a',
        epoch: 0,
        case: { weight: 1 },
        scorecard: { ratios: new Map() },
        metadata: {},
        outcome: 'answered',
        answer: 'an answer',
      },
    ],
  );

// The section's table as its columns and the text of each row.
const table = (logs: readonly [Built, ...Built[]]) => {
  const [primitive] = new Build(logs).primitives;
  assert.ok(primitive instanceof Table);
  return {
    columns: primitive.columns,
    rows: primitive.rows.map((cells) => cells.map(({ text }) => text)),
    tones: new Set(primitive.rows.flat().map(({ tone }) => tone)),
  };
};

test('the table has a row for each run, in the order given, with its label and its build time or reused, all neutral', () => {
  const shown = table([
    run('bge-small', 160_000),
    run('embeddinggemma-2', 'reused'),
    run('qwen3-embedding', 1_308_000),
  ]);

  assert.deepEqual(shown, {
    columns: ['run', 'build'],
    rows: [
      ['bge-small', '160.00 s'],
      ['embeddinggemma-2', 'reused'],
      ['qwen3-embedding', '1308.00 s'],
    ],
    tones: new Set(['neutral']),
  });
});

test('a build time shows in seconds with two decimals', () => {
  const shown = table([run('bge-small', 1237)]);

  assert.deepEqual(shown.rows, [['bge-small', '1.24 s']]);
});

void test.each(
  [
    {
      name: 'the one run built',
      logs: [run('bge-small', 160_000)],
      claim: 'The one run built in 160.00 s',
    },
    {
      name: 'the one run reused its build',
      logs: [run('bge-small', 'reused')],
      claim: 'The one run reused its build',
    },
    {
      name: 'every run built, in different times',
      logs: [run('bge-small', 160_000), run('qwen3-embedding', 1_308_000)],
      claim: 'All 2 runs built, in 160.00 s to 1308.00 s',
    },
    {
      name: 'every run built, the longest first',
      logs: [
        run('qwen3-embedding', 1_308_000),
        run('bge-small', 160_000),
        run('embeddinggemma-2', 876_000),
      ],
      claim: 'All 3 runs built, in 160.00 s to 1308.00 s',
    },
    {
      name: 'every run built, in times that read the same',
      logs: [run('bge-small', 2000), run('qwen3-embedding', 2001)],
      claim: 'All 2 runs built, in 2.00 s',
    },
    {
      name: 'every run reused its build',
      logs: [run('bge-small', 'reused'), run('qwen3-embedding', 'reused')],
      claim: 'All 2 runs reused their build',
    },
    {
      name: 'one of many runs built',
      logs: [
        run('bge-small', 'reused'),
        run('embeddinggemma-2', 876_000),
        run('qwen3-embedding', 'reused'),
      ],
      claim: '1 of 3 runs built, in 876.00 s; 2 reused their build',
    },
    {
      name: 'one of many runs reused its build',
      logs: [
        run('bge-small', 160_000),
        run('embeddinggemma-2', 876_000),
        run('qwen3-embedding', 'reused'),
      ],
      claim: '2 of 3 runs built, in 160.00 s to 876.00 s; 1 reused its build',
    },
    {
      name: 'thousands of runs, most of them built',
      logs: [
        run('first', 1000),
        ...Array.from({ length: 1199 }, (_, at) => run(`built-${at}`, 1000)),
        ...Array.from({ length: 1034 }, (_, at) =>
          run(`reused-${at}`, 'reused'),
        ),
      ],
      claim: '1,200 of 2,234 runs built, in 1.00 s; 1,034 reused their build',
    },
    {
      name: 'thousands of runs built',
      logs: [
        run('first', 1000),
        ...Array.from({ length: 1199 }, (_, at) => run(`built-${at}`, 1000)),
      ],
      claim: 'All 1,200 runs built, in 1.00 s',
    },
    {
      name: 'thousands of runs reused their build',
      logs: [
        run('first', 'reused'),
        ...Array.from({ length: 1199 }, (_, at) =>
          run(`reused-${at}`, 'reused'),
        ),
      ],
      claim: 'All 1,200 runs reused their build',
    },
  ] satisfies {
    name: string;
    logs: [Built, ...Built[]];
    claim: string;
  }[],
  ({ name, logs, claim }) =>
    test(`the claim when ${name}`, () => {
      assert.equal(new Build(logs).claim, claim);
    }),
);

void test.each(
  [
    {
      name: 'with a built and a reused run',
      logs: [run('bge-small', 160_000), run('embeddinggemma-2', 'reused')],
    },
    {
      name: 'with every run reused',
      logs: [run('bge-small', 'reused')],
    },
  ] satisfies { name: string; logs: [Built, ...Built[]] }[],
  ({ name, logs }) =>
    test(`a Build section ${name} renders as HTML and Markdown with its claim, its table and no NaN`, () => {
      const built = new Build(logs);
      const { html, markdown, heading, blocks } = render(built);

      assert.deepEqual(
        {
          html: {
            claim: html.includes(built.claim),
            nan: html.includes('NaN'),
          },
          markdown: { heading, blocks, nan: markdown.includes('NaN') },
        },
        {
          html: { claim: true, nan: false },
          markdown: {
            heading: built.claim,
            blocks: [[['run', 'build'], ...table(logs).rows]],
            nan: false,
          },
        },
      );
    }),
);

test('the types refuse a log with no build and a log whose reused build holds a time, and take a log with a build whatever the parts of its samples', () => {
  const info = { id: 'eval-1', label: 'bge-small', createdAt: new Date(0) };
  const core: Sample<string, Weighted> = {
    test: 'a',
    epoch: 0,
    case: { weight: 1 },
    scorecard: { ratios: new Map() },
    metadata: {},
    outcome: 'answered',
    answer: 'an answer',
  };
  const modelCall: ModelCall = {
    replayed: false,
    latencyMs: 2000,
    requestModel: 'claude-haiku-5-5',
    responseModel: undefined,
    usage: undefined,
  };

  // @ts-expect-error A run with no build has no build to show.
  const withoutBuild = () => new Build([new RunLog(info, [core])]);
  const fromBoolean = (cached: boolean, latencyMs: number) =>
    new Build([
      // @ts-expect-error A reused build has no time of its own.
      new RunLog({ ...info, build: { replayed: cached, latencyMs } }, [core]),
    ]);
  const ofModelCalls = new Build([
    new RunLog({ ...info, build: { replayed: false, latencyMs: 3000 } }, [
      { ...core, call: modelCall, calls: [modelCall] },
    ]),
  ]);

  // The first two claims of this test are the errors that the type checker
  // must give; a Build of a log of model calls with a build builds.
  assert.deepEqual(
    [typeof withoutBuild, typeof fromBoolean, ofModelCalls.claim],
    ['function', 'function', 'The one run built in 3.00 s'],
  );
});
