import assert from 'node:assert/strict';

import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  BeirLayout,
  JsonLinesQrels,
  JsonLinesRun,
  JsonQrels,
  Qrels,
  RefusedDataError,
  Run,
  TrecRun,
} from './index.ts';

// The keys of the optimize skill of agent-plugin (#8963), whose eval writes
// a record for each query.
const hostKeys = {
  query: 'query',
  documents: 'top',
  document: 'ref',
  score: 'score',
} as const;

test("jsonLinesQrels.parse reads MTEB's qrels rows: a number id is its string, a grade is a whole number or its string, and other fields are ignored", () => {
  const text = [
    '{"query-id": "q1", "corpus-id": "d1", "score": 2}',
    '{"query-id": 7, "corpus-id": 31, "score": "1", "note": "pooled"}',
    '{"query-id": "q1", "corpus-id": "d2", "score": -1}\r',
    '{"query-id": "q1", "corpus-id": "d3", "score": 0.0}',
    '',
  ].join('\n');

  const qrels = new JsonLinesQrels().parse(text);

  assert.deepEqual(JSON.parse(new JsonQrels().stringify(qrels)), {
    q1: { d1: 2, d2: -1, d3: 0 },
    7: { 31: 1 },
  });
});

test('jsonLinesQrels.parse reads the keys that the host names, and keeps the default of each key it leaves out', () => {
  const qrels = new JsonLinesQrels({ document: 'ref', grade: 'grade' }).parse(
    '{"query-id": "q1", "ref": "doc-7", "grade": 2}\n',
  );

  assert.deepEqual(JSON.parse(new JsonQrels().stringify(qrels)), {
    q1: { 'doc-7': 2 },
  });
});

test('jsonLinesQrels.parse reads a last line that no newline ends', () => {
  const qrels = new JsonLinesQrels().parse(
    '{"query-id": "q1", "corpus-id": "d1", "score": 2}\n{"query-id": "q2", "corpus-id": "d2", "score": 1}',
  );

  assert.deepEqual(JSON.parse(new JsonQrels().stringify(qrels)), {
    q1: { d1: 2 },
    q2: { d2: 1 },
  });
});

test('jsonLinesQrels.stringify writes a line for each grade under the keys, in the order of the qrels, and parse reads it back to the same qrels', () => {
  // JSON holds an id with white space, which no TREC file can.
  const qrels = new Qrels(
    new Map([
      [
        'q1',
        new Map([
          ['d1', 2],
          ['d2', 0],
        ]),
      ],
      ['q 2', new Map([['d 1', 1]])],
    ]),
  );
  const format = new JsonLinesQrels({ query: 'query' });

  const text = format.stringify(qrels);

  assert.deepEqual(
    [text, new JsonQrels().stringify(format.parse(text))],
    [
      '{"query":"q1","corpus-id":"d1","score":2}\n{"query":"q1","corpus-id":"d2","score":0}\n{"query":"q 2","corpus-id":"d 1","score":1}\n',
      new JsonQrels().stringify(qrels),
    ],
  );
});

void test.each(
  [
    {
      refusal: 'a line that is not JSON',
      text: '{"query-id": "q1", "corpus-id": "d1", "score": 1}\nnot json\n',
      message: /^line 2: not JSON: /,
    },
    {
      refusal: 'a blank line before the last',
      text: '{"query-id": "q1", "corpus-id": "d1", "score": 1}\n\n{"query-id": "q2", "corpus-id": "d1", "score": 1}\n',
      message: /^line 2: not JSON: /,
    },
    {
      refusal: 'a line that is a list',
      text: '["q1", "d1", 1]\n',
      message: /^line 1: a line is a JSON object/,
    },
    {
      refusal: 'a missing query id',
      text: '{"corpus-id": "d1", "score": 1}\n',
      message: /^line 1: query-id is a string or a number/,
    },
    {
      refusal: 'a grade that is not a whole number',
      text: '{"query-id": "q1", "corpus-id": "d1", "score": 1.5}\n',
      message: /^line 1: the grade of "d1" is a whole number, not 1\.5$/,
    },
    {
      refusal: 'a grade that is a JSON boolean',
      text: '{"query-id": "q1", "corpus-id": "d1", "score": true}\n',
      message: /score is a whole number or its string, not true/,
    },
    {
      refusal: 'a pair graded twice',
      text: '{"query-id": "q1", "corpus-id": "d1", "score": 1}\n{"query-id": "q1", "corpus-id": "d1", "score": 0}\n',
      message:
        /^line 2: the document "d1" of the query "q1" is graded a second time$/,
    },
    {
      refusal: 'text with no line',
      text: '',
      message: /^the qrels hold one query or more, not none$/,
    },
  ],
  ({ refusal, text, message }) =>
    test(`jsonLinesQrels.parse refuses ${refusal} with a RefusedDataError`, () => {
      assert.throws(
        () => new JsonLinesQrels().parse(text),
        (thrown) =>
          thrown instanceof RefusedDataError && message.test(thrown.message),
      );
    }),
);

test('new JsonLinesQrels refuses one key for two roles with a RangeError', () => {
  assert.throws(
    () => new JsonLinesQrels({ document: 'query-id' }),
    new RangeError(
      'The JSON Lines qrels take one key for each role, and "query-id" is the key of both query and document',
    ),
  );
});

test('jsonLinesRun.parse reads a line for each query under the keys of the host, ranks the documents by score as trec_eval does, and names the run as it is told', () => {
  const text = [
    '{"query": "q1", "top": [{"ref": "a", "score": 0.5}, {"ref": "c", "score": 0.9}, {"ref": "b", "score": 0.5}], "latency": 12}',
    '{"query": 2, "top": [{"ref": 7, "score": -1e-7}]}',
    '',
  ].join('\n');

  const run = new JsonLinesRun(hostKeys).parse(text, { name: 'hybrid' });

  assert.equal(
    new TrecRun().stringify(run),
    'q1 Q0 c 1 0.9 hybrid\nq1 Q0 b 2 0.5 hybrid\nq1 Q0 a 3 0.5 hybrid\n2 Q0 7 1 -1e-7 hybrid\n',
  );
});

test('jsonLinesRun.parse reads a last line that no newline ends', () => {
  const run = new JsonLinesRun(hostKeys).parse(
    '{"query": "q1", "top": [{"ref": "a", "score": 1}]}\n{"query": "q2", "top": [{"ref": "b", "score": 2}]}',
    { name: 'r' },
  );

  assert.deepEqual(
    [run.ranked('q1'), run.ranked('q2')],
    [[{ id: 'a', score: 1 }], [{ id: 'b', score: 2 }]],
  );
});

test('beirLayout.readTopics reads the last line of corpus.jsonl and of queries.jsonl that no newline ends', async () => {
  await using folder = await new TemporaryFiles().directory('unterminated-', {
    files: {
      'corpus.jsonl':
        '{"_id": "d1", "text": "first"}\n{"_id": "d2", "text": "second"}',
      'queries.jsonl':
        '{"_id": "q1", "text": "one"}\n{"_id": "q2", "text": "two"}',
    },
  });

  const { corpus, queries } = await new BeirLayout({
    split: 'test',
  }).readTopics(new DirFileSystem(folder.path));

  assert.deepEqual(await Array.fromAsync(corpus), [
    ['d1', { title: undefined, text: 'first' }],
    ['d2', { title: undefined, text: 'second' }],
  ]);
  assert.deepEqual(
    queries,
    new Map([
      ['q1', 'one'],
      ['q2', 'two'],
    ]),
  );
});

test('jsonLinesRun.parse leaves out a query whose list holds no document, as a TREC run cannot hold it, and reads text with no line as the run that answered no query', () => {
  const format = new JsonLinesRun(hostKeys);

  const run = format.parse(
    '{"query": "q1", "top": []}\n{"query": "q2", "top": [{"ref": "a", "score": 1}]}\n',
    { name: 'r' },
  );

  assert.deepEqual(
    [[...run.queries], [...format.parse('', { name: 'r' }).queries]],
    [['q2'], []],
  );
});

test('jsonLinesRun.stringify writes a line for each query with its documents in trec_eval order, and parse reads it back to the same run', () => {
  const run = new Run(
    new Map([
      [
        'q1',
        [
          { id: 'a', score: 0.1 },
          { id: 'b', score: 0.30000000000000004 },
        ],
      ],
      ['q2', [{ id: 'c', score: 2 }]],
    ]),
    { name: 'bm25' },
  );
  const format = new JsonLinesRun(hostKeys);

  const text = format.stringify(run);

  assert.deepEqual(
    [
      text,
      new TrecRun().stringify(format.parse(text, { name: 'bm25' })),
      format.stringify(new Run(new Map(), { name: 'bm25' })),
    ],
    [
      '{"query":"q1","top":[{"ref":"b","score":0.30000000000000004},{"ref":"a","score":0.1}]}\n{"query":"q2","top":[{"ref":"c","score":2}]}\n',
      new TrecRun().stringify(run),
      '',
    ],
  );
});

void test.each(
  [
    {
      refusal: 'a line that is not JSON',
      text: '{"query": "q1", "top": []}\n{"query": \n',
      message: /^line 2: not JSON: /,
    },
    {
      refusal: 'a query listed twice',
      text: '{"query": "q1", "top": []}\n{"query": "q1", "top": []}\n',
      message: /^line 2: the query "q1" is listed a second time$/,
    },
    {
      refusal: 'a list that is an object',
      text: '{"query": "q1", "top": {"a": 0.5}}\n',
      message: /^line 1: top is a list of scored documents/,
    },
    {
      refusal: 'an entry that is not an object',
      text: '{"query": "q1", "top": ["a"]}\n',
      message: /^line 1: entry 1 of top is a JSON object/,
    },
    {
      refusal: 'an entry with no document id',
      text: '{"query": "q1", "top": [{"score": 0.5}]}\n',
      message: /^line 1: entry 1 of top: ref is a string or a number/,
    },
    {
      refusal: 'an empty query id',
      text: '{"query": "", "top": [{"ref": "a", "score": 1}]}\n',
      message: /^line 1: query is a non-empty string or a number, not ""$/,
    },
    {
      refusal: 'an entry with an empty document id',
      text: '{"query": "q1", "top": [{"ref": "a", "score": 1}, {"ref": "", "score": 0}]}\n',
      message:
        /^line 1: entry 2 of top: ref is a non-empty string or a number, not ""$/,
    },
    {
      refusal: 'a score that is a string',
      text: '{"query": "q1", "top": [{"ref": "a", "score": "0.5"}]}\n',
      message: /entry 1 of top: score is a number, not "0.5"/,
    },
    {
      refusal: 'a score beyond the doubles, which JSON.parse reads as Infinity',
      text: '{"query": "q1", "top": [{"ref": "a", "score": 1e400}]}\n',
      message: /entry 1 of top: score is a finite number, not Infinity/,
    },
    {
      refusal: 'a document listed twice for a query',
      text: '{"query": "q1", "top": [{"ref": "a", "score": 1}, {"ref": "a", "score": 0}]}\n',
      message:
        /^line 1: the document "a" of the query "q1" is listed a second time$/,
    },
  ],
  ({ refusal, text, message }) =>
    test(`jsonLinesRun.parse refuses ${refusal} with a RefusedDataError`, () => {
      assert.throws(
        () => new JsonLinesRun(hostKeys).parse(text, { name: 'r' }),
        (thrown) =>
          thrown instanceof RefusedDataError && message.test(thrown.message),
      );
    }),
);

void test.each(
  [
    {
      keys: { ...hostKeys, documents: 'query' },
      message: /"query" is the key of both query and documents/,
    },
    {
      keys: { ...hostKeys, score: 'ref' },
      message: /"ref" is the key of both document and score/,
    },
  ],
  ({ keys, message }) =>
    test(`new JsonLinesRun refuses one key for two roles of a line or of an entry: ${JSON.stringify(keys)}`, () => {
      assert.throws(() => new JsonLinesRun(keys), message);
    }),
);

test('new JsonLinesRun takes one key for a role of a line and a role of an entry, as they are read from other objects', () => {
  const run = new JsonLinesRun({
    query: 'id',
    documents: 'hits',
    document: 'id',
    score: 'score',
  }).parse('{"id": "q1", "hits": [{"id": "a", "score": 1}]}\n', {
    name: 'r',
  });

  assert.deepEqual(run.ranked('q1'), [{ id: 'a', score: 1 }]);
});
