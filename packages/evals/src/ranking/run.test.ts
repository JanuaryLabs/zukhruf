import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  RefusedDataError,
  Run,
  type ScoredDocument,
  TrecRun,
} from './index.ts';

const scored = (
  entries: Readonly<Record<string, Readonly<Record<string, number>>>>,
) =>
  new Map(
    Object.entries(entries).map(([query, documents]) => [
      query,
      Object.entries(documents).map(([id, score]) => ({ id, score })),
    ]),
  );

const ids = (documents: readonly ScoredDocument[]) =>
  documents.map(({ id }) => id);

test('run.ranked gives the documents of the query in trec_eval order: the score from the highest, then the greater id', () => {
  const run = new Run(scored({ q1: { a: 1, d10: 2, d2: 2, b: 1, d1: 2 } }), {
    name: 'bm25',
  });

  assert.deepEqual(ids(run.ranked('q1')), ['d2', 'd10', 'd1', 'b', 'a']);
});

test('trecRun.stringify writes Q0 and the place from 1 in trec_eval order, and trecRun.parse reads it back to the same run', () => {
  const run = new Run(
    scored({ q2: { b: 0.5, a: 0.5, c: 1e-7 }, q1: { d1: -2, d2: 3 } }),
    { name: 'bm25' },
  );

  const text = new TrecRun().stringify(run);
  const read = new TrecRun().parse(text, { name: 'bm25' });

  assert.equal(
    text,
    'q2 Q0 b 1 0.5 bm25\nq2 Q0 a 2 0.5 bm25\nq2 Q0 c 3 1e-7 bm25\nq1 Q0 d2 1 3 bm25\nq1 Q0 d1 2 -2 bm25\n',
  );
  assert.equal(read.name, 'bm25');
  assert.deepEqual([...read.queries], ['q2', 'q1']);
  for (const query of run.queries)
    assert.deepEqual(read.ranked(query), run.ranked(query));
});

test('trecRun.parse drops the iteration and the rank, ignores the fields after the name, and gives the run the name it is given', () => {
  const run = new TrecRun().parse(
    'q1 7 a 1 0.25 bm25\nq1 Q0 b 1 0.75 bm25 trailing fields\nq2 x c 99 1 bm25\n',
    { name: 'bm25' },
  );

  assert.deepEqual(run.ranked('q1'), [
    { id: 'b', score: 0.75 },
    { id: 'a', score: 0.25 },
  ]);
  assert.equal(run.name, 'bm25');
});

test('trecRun.stringify writes a run that answered no query as an empty file, and trecRun.parse reads it back to that run', () => {
  const run = new Run(new Map(), { name: 'trigram' });

  const text = new TrecRun().stringify(run);
  const read = new TrecRun().parse(text, { name: 'trigram' });

  assert.equal(text, '');
  assert.equal(read.name, 'trigram');
  assert.deepEqual([...read.queries], []);
});

test('trecRun.parse reads a file of comments and blank lines as a run that answered no query', () => {
  const run = new TrecRun().parse('# nothing here\n\n', { name: 'trigram' });

  assert.deepEqual([...run.queries], []);
});

void test.each(
  [
    {
      refusal: 'a line of 5 fields',
      text: 'q1 Q0 a 1 0.5\n',
      message: /Line 1 of the TREC run has 6 fields or more/,
    },
    {
      refusal: 'a document listed twice for a query',
      text: 'q1 Q0 a 1 0.5 r\nq2 Q0 a 1 0.5 r\nq1 Q0 a 2 0.1 r\n',
      message:
        /Line 3 of the TREC run lists the document "a" of the query "q1" a second time/,
    },
    {
      refusal: 'a score that is not a number',
      text: 'q1 Q0 a 1 high r\n',
      message:
        /Line 1 of the TREC run: the score of "a" is a finite decimal number, not "high"/,
    },
    {
      refusal: 'an infinite score, which trec_eval reads',
      text: 'q1 Q0 a 1 inf r\n',
      message: /not "inf"/,
    },
    {
      refusal: 'a score that overflows a double',
      text: 'q1 Q0 a 1 1e999 r\n',
      message: /not "1e999"/,
    },
    {
      refusal: "a hex score, which Python's float() does not read",
      text: 'q1 Q0 a 1 0x10 r\n',
      message: /not "0x10"/,
    },
    {
      refusal: 'a line that names another run',
      text: 'q1 Q0 a 1 0.5 r\nq1 Q0 b 2 0.4 bm25\n',
      message: /Line 2 of the TREC run names the run "bm25", not "r"/,
    },
  ],
  ({ refusal, text, message }) =>
    test(`trecRun.parse refuses ${refusal} with a RefusedDataError`, () => {
      assert.throws(
        () => new TrecRun().parse(text, { name: 'r' }),
        (error) =>
          error instanceof RefusedDataError && message.test(error.message),
      );
    }),
);

void test.each(
  [
    {
      refusal: 'a query with no documents',
      documents: new Map([['q1', []]]),
      name: 'r',
      message: /The query "q1" of the run has one document or more/,
    },
    {
      refusal: 'a document listed twice for a query',
      documents: new Map([
        [
          'q1',
          [
            { id: 'a', score: 1 },
            { id: 'a', score: 2 },
          ],
        ],
      ]),
      name: 'r',
      message: /The run lists the document "a" of the query "q1" twice/,
    },
    {
      refusal: 'a score that is NaN',
      documents: new Map([['q1', [{ id: 'a', score: Number.NaN }]]]),
      name: 'r',
      message:
        /The score of the document "a" of the query "q1" is a finite number, not NaN/,
    },
    {
      refusal: 'an infinite score',
      documents: new Map([
        ['q1', [{ id: 'a', score: Number.POSITIVE_INFINITY }]],
      ]),
      name: 'r',
      message: /is a finite number, not Infinity/,
    },
    {
      refusal: 'an empty name',
      documents: new Map([['q1', [{ id: 'a', score: 1 }]]]),
      name: '',
      message: /The name of a run is one word/,
    },
    {
      refusal: 'a name with white space',
      documents: new Map([['q1', [{ id: 'a', score: 1 }]]]),
      name: 'bm25 tuned',
      message:
        /The name of a run is one word, as a TREC run line holds it, not "bm25 tuned"/,
    },
  ],
  ({ refusal, documents, name, message }) =>
    test(`new Run refuses ${refusal} with a RangeError`, () => {
      assert.throws(
        () => new Run(documents, { name }),
        (error) => error instanceof RangeError && message.test(error.message),
      );
    }),
);

void test.each(
  [
    { part: 'a query id', documents: scored({ 'q 1': { a: 1 } }) },
    { part: 'a document id', documents: scored({ q1: { 'a\tb': 1 } }) },
  ],
  ({ part, documents }) =>
    test(`trecRun.stringify refuses ${part} with white space with a RangeError`, () => {
      const run = new Run(documents, { name: 'r' });

      assert.throws(
        () => new TrecRun().stringify(run),
        (error) =>
          error instanceof RangeError &&
          /A TREC file cannot hold the id/.test(error.message),
      );
    }),
);

test('run.ranked refuses a query that the run lacks with a RangeError', () => {
  const run = new Run(scored({ q1: { a: 1 } }), { name: 'r' });

  assert.throws(
    () => run.ranked('q2'),
    (error) =>
      error instanceof RangeError &&
      /The run holds no query "q2"/.test(error.message),
  );
});
