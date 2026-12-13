import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { RunLog, type Sample, Table, type Weighted } from '../index.ts';
import { render } from '../testing/render.ts';
import { Throughput } from './index.ts';

type Walled = RunLog<
  string,
  Weighted,
  unknown,
  { readonly wall: { readonly ms: number; readonly concurrency: number } }
>;

// A run of the given number of answered samples, by its label, with the wall
// time it took for them at the given concurrency.
const run = (
  label: string,
  answers: number,
  ms: number,
  concurrency: number,
): Walled =>
  new RunLog(
    {
      id: `eval-${label}`,
      label,
      createdAt: new Date(0),
      wall: { ms, concurrency },
    },
    Array.from({ length: answers }, (_, at): Sample<string, Weighted> => ({
      test: `q-${at}`,
      epoch: 0,
      case: { weight: 1 },
      scorecard: { ratios: new Map() },
      metadata: {},
      outcome: 'answered',
      answer: 'an answer',
    })),
  );

// The section's table as its columns and the text of each row.
const table = (logs: readonly [Walled, ...Walled[]]) => {
  const [primitive] = new Throughput(logs).primitives;
  assert.ok(primitive instanceof Table);
  return {
    columns: primitive.columns,
    rows: primitive.rows.map((cells) => cells.map(({ text }) => text)),
    tones: new Set(primitive.rows.flat().map(({ tone }) => tone)),
  };
};

test('the table has a row for each run, in the order given, with its answers, concurrency, wall time and answers per second, all neutral', () => {
  // 300 answers in 2.5 s are 120 a second; 300 in 9.31 s are 32.2 a second.
  const shown = table([
    run('sqlite-bm25', 300, 2500, 1),
    run('qwen3-embedding', 300, 9310, 4),
  ]);

  assert.deepEqual(shown, {
    columns: ['run', 'answers', 'concurrency', 'wall time', 'answers/s'],
    rows: [
      ['sqlite-bm25', '300', '1', '2.50 s', '120'],
      ['qwen3-embedding', '300', '4', '9.31 s', '32.2'],
    ],
    tones: new Set(['neutral']),
  });
});

test('the answers per second are the answers over the wall time in seconds, to one decimal with a separator', () => {
  // 5,000 answers in 3 s are 1,666.67 a second.
  const shown = table([run('sqlite-bm25', 5000, 3000, 8)]);

  assert.deepEqual(shown.rows, [
    ['sqlite-bm25', '5,000', '8', '3.00 s', '1,666.7'],
  ]);
});

void test.each(
  [
    {
      name: 'of one run',
      logs: [run('sqlite-bm25', 300, 2500, 1)],
      claim: 'sqlite-bm25 gave 120 answers per second at concurrency 1',
    },
    {
      name: 'of many runs at different rates',
      logs: [
        run('qwen3-embedding', 300, 9310, 4),
        run('sqlite-bm25', 300, 2500, 1),
        run('bge-small', 300, 5000, 1),
      ],
      claim:
        'sqlite-bm25 gave the most answers per second, 120, and qwen3-embedding the fewest, 32.2',
    },
    {
      name: 'of many runs at rates that read the same',
      logs: [run('bge-small', 100, 1000, 1), run('sqlite-bm25', 200, 2000, 2)],
      claim: 'All 2 runs gave 100 answers per second',
    },
    {
      name: 'of thousands of runs',
      logs: Array.from({ length: 1200 }, (_, at) =>
        run(`run-${at}`, 10, 1000, 1),
      ),
      claim: 'All 1,200 runs gave 10 answers per second',
    },
  ] satisfies { name: string; logs: Walled[]; claim: string }[],
  ({ name, logs: [first, ...rest], claim }) =>
    test(`the claim ${name}`, () => {
      assert.ok(first !== undefined);
      assert.equal(new Throughput([first, ...rest]).claim, claim);
    }),
);

void test.each(
  [
    {
      name: 'a wall time of 0 ms',
      wall: { ms: 0, concurrency: 1 },
      message: 'The wall time of the run sqlite-bm25 is more than 0 ms',
    },
    {
      name: 'a wall time that is not a number',
      wall: { ms: Number.NaN, concurrency: 1 },
      message: 'The wall time of the run sqlite-bm25 is more than 0 ms',
    },
    {
      name: 'a concurrency of 0',
      wall: { ms: 1000, concurrency: 0 },
      message:
        'The concurrency of the run sqlite-bm25 is a whole number of 1 or more',
    },
    {
      name: 'a concurrency that is not whole',
      wall: { ms: 1000, concurrency: 1.5 },
      message:
        'The concurrency of the run sqlite-bm25 is a whole number of 1 or more',
    },
  ],
  ({ name, wall, message }) =>
    test(`a run with ${name} is a RangeError`, () => {
      assert.throws(
        () =>
          new Throughput([run('sqlite-bm25', 10, wall.ms, wall.concurrency)]),
        { name: 'RangeError', message },
      );
    }),
);

test('a Throughput section renders as HTML and Markdown with its claim, its table and no NaN', () => {
  const logs: [Walled, ...Walled[]] = [
    run('sqlite-bm25', 300, 2500, 1),
    run('qwen3-embedding', 300, 9310, 4),
  ];
  const built = new Throughput(logs);
  const { html, markdown, heading, blocks } = render(built);

  assert.deepEqual(
    {
      html: { claim: html.includes(built.claim), nan: html.includes('NaN') },
      markdown: { heading, blocks, nan: markdown.includes('NaN') },
    },
    {
      html: { claim: true, nan: false },
      markdown: {
        heading: built.claim,
        blocks: [[table(logs).columns, ...table(logs).rows]],
        nan: false,
      },
    },
  );
});

test('the types refuse a log with no wall time and a wall time with no concurrency', () => {
  const info = { id: 'eval-1', label: 'sqlite-bm25', createdAt: new Date(0) };

  // @ts-expect-error A run with no wall time has no throughput.
  const withoutWall = () => new Throughput([new RunLog(info, [])]);
  const withoutConcurrency = () =>
    // @ts-expect-error A wall time reads only with the concurrency it ran at.
    new Throughput([new RunLog({ ...info, wall: { ms: 1000 } }, [])]);

  // The claims of this test are the errors that the type checker must give.
  assert.deepEqual(
    [typeof withoutWall, typeof withoutConcurrency],
    ['function', 'function'],
  );
});
