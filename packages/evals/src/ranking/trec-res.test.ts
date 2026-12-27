import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { RefusedDataError, TrecRes } from './index.ts';

test("trecRes.stringify writes the runid line, then each measure's tab-separated query lines with the full double and its all line, the plain sum of its values over their count", () => {
  const text = new TrecRes().stringify({
    run: 'bm25',
    scores: new Map([
      [
        'nDCG@10',
        new Map([
          ['q2', 0.1],
          ['q1', 0.2],
          ['q3', 0.3],
        ]),
      ],
      ['MRR', new Map([['q2', 1e-7]])],
    ]),
  });

  assert.equal(
    text,
    'runid\tall\tbm25\nnDCG@10\tq2\t0.1\nnDCG@10\tq1\t0.2\nnDCG@10\tq3\t0.3\nnDCG@10\tall\t0.20000000000000004\nMRR\tq2\t1e-7\nMRR\tall\t1e-7\n',
  );
});

test('trecRes.parse reads back the run and the value of each measure for each query that stringify wrote, in their order', () => {
  const format = new TrecRes();
  const scores = {
    run: 'bm25',
    scores: new Map([
      [
        'nDCG@10',
        new Map([
          ['q2', 0.6131471927654584],
          ['q1', 0],
        ]),
      ],
      ['R@100', new Map([['q2', 0.9336666666666668]])],
    ]),
  };

  const parsed = format.parse(format.stringify(scores));

  assert.deepEqual(parsed, scores);
  assert.deepEqual(
    [...parsed.scores].map(([measure, queries]) => [
      measure,
      [...queries.keys()],
    ]),
    [
      ['nDCG@10', ['q2', 'q1']],
      ['R@100', ['q2']],
    ],
  );
});

test('trecRes.parse reads the lines as trec_eval reads a TREC file: split on any white space, CRLF too, with blank lines and # lines skipped, and the all lines not read', () => {
  const parsed = new TrecRes().parse(
    '# scores\r\nrunid  all bm25\r\n\r\nMRR q1   0.5\r\nMRR all 0.9\r\n',
  );

  assert.deepEqual(parsed, {
    run: 'bm25',
    scores: new Map([['MRR', new Map([['q1', 0.5]])]]),
  });
});

void test.each(
  [
    {
      refusal: 'a line of 2 fields',
      text: 'runid all bm25\nMRR q1\n',
      message: /^line 2: a line of trec_eval -q scores has 3 fields/,
    },
    {
      refusal: 'a value that is not a number',
      text: 'runid all bm25\nMRR q1 high\n',
      message:
        /^line 2: the value of MRR for "q1" is a finite decimal number, not "high"/,
    },
    {
      refusal: 'an all line that is not a number',
      text: 'runid all bm25\nMRR q1 0.5\nMRR all NaN\n',
      message: /not "NaN"/,
    },
    {
      refusal: 'a hex value',
      text: 'runid all bm25\nMRR q1 0x1\n',
      message: /not "0x1"/,
    },
    {
      refusal: 'a measure given twice for a query',
      text: 'runid all bm25\nMRR q1 0.5\nMRR q1 1\n',
      message: /^line 3: the value of MRR for "q1" is given a second time$/,
    },
    {
      refusal: 'text with no runid line',
      text: 'MRR q1 0.5\n',
      message: /^the scores hold no line "runid all <run>"$/,
    },
  ],
  ({ refusal, text, message }) =>
    test(`trecRes.parse refuses ${refusal} with a RefusedDataError`, () => {
      assert.throws(
        () => new TrecRes().parse(text),
        (error) =>
          error instanceof RefusedDataError && message.test(error.message),
      );
    }),
);

void test.each(
  [
    {
      refusal: 'a measure named runid, which names the run',
      run: 'bm25',
      measure: 'runid',
      queries: new Map([['q1', 0.5]]),
      message: /no measure takes that name/,
    },
    {
      refusal: 'a query named all, which holds the mean',
      run: 'bm25',
      measure: 'MRR',
      queries: new Map([['all', 0.5]]),
      message: /no query takes that name/,
    },
    {
      refusal: 'a measure with no query',
      run: 'bm25',
      measure: 'MRR',
      queries: new Map<string, number>(),
      message: /has a value for one query or more, not none/,
    },
    {
      refusal: 'a value that is not finite',
      run: 'bm25',
      measure: 'MRR',
      queries: new Map([['q1', Number.NaN]]),
      message: /The value of MRR for "q1" is a finite number, not NaN/,
    },
    {
      refusal: 'a run name with a space',
      run: 'bm 25',
      measure: 'MRR',
      queries: new Map([['q1', 0.5]]),
      message: /cannot hold the id "bm 25"/,
    },
    {
      refusal: 'a measure name with a space',
      run: 'bm25',
      measure: 'nDCG @10',
      queries: new Map([['q1', 0.5]]),
      message: /cannot hold the id "nDCG @10"/,
    },
    {
      refusal: 'a query with a tab',
      run: 'bm25',
      measure: 'MRR',
      queries: new Map([['q\t1', 0.5]]),
      message: /cannot hold the id "q\\t1"/,
    },
    {
      refusal: 'an empty run name',
      run: '',
      measure: 'MRR',
      queries: new Map([['q1', 0.5]]),
      message: /cannot hold the id ""/,
    },
    {
      refusal: 'an empty measure name',
      run: 'bm25',
      measure: '',
      queries: new Map([['q1', 0.5]]),
      message: /cannot hold the id ""/,
    },
    {
      refusal: 'an empty query id',
      run: 'bm25',
      measure: 'MRR',
      queries: new Map([['', 0.5]]),
      message: /cannot hold the id ""/,
    },
  ],
  ({ refusal, run, measure, queries, message }) =>
    test(`trecRes.stringify refuses ${refusal} with a RangeError, as parse could not read it back`, () => {
      assert.throws(
        () =>
          new TrecRes().stringify({
            run,
            scores: new Map([[measure, queries]]),
          }),
        (error) => error instanceof RangeError && message.test(error.message),
      );
    }),
);
