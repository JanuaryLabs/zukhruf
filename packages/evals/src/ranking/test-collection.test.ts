import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Qrels, TestCollection } from './index.ts';

const lines = (...rows: readonly unknown[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join('');

test('TestCollection.read reads a BEIR folder as BEIR does: an optional title, other fields ignored, a number _id as its string, CRLF lines, and only the queries of the qrels, in their order', async () => {
  await using folder = await new TemporaryFiles().directory('beir-', {
    files: {
      'corpus.jsonl':
        '{"_id": "d1", "title": "One", "text": "first", "metadata": {"a": 1}}\r\n' +
        '{"_id": 7, "text": "untitled"}\r\n',
      'queries.jsonl': lines(
        { _id: 'q1', text: 'one', metadata: {} },
        { _id: 'q2', text: 'two' },
        { _id: 'q3', text: 'not judged' },
      ),
      'qrels/test.tsv': 'query-id\tcorpus-id\tscore\nq2\t7\t1\nq1\td1\t2\n',
    },
  });

  const collection = await TestCollection.read(folder.path, {
    format: 'beir',
    split: 'test',
  });

  assert.deepEqual(
    collection.corpus,
    new Map([
      ['d1', { title: 'One', text: 'first' }],
      ['7', { title: undefined, text: 'untitled' }],
    ]),
  );
  assert.deepEqual(
    [...collection.queries],
    [
      ['q2', 'two'],
      ['q1', 'one'],
    ],
  );
  assert.deepEqual(JSON.parse(collection.qrels.toJson()), {
    q2: { '7': 1 },
    q1: { d1: 2 },
  });
});

test('TestCollection.read with the json layout reads qrels.json in place of the TSV', async () => {
  await using folder = await new TemporaryFiles().directory('json-', {
    files: {
      'corpus.jsonl': lines({ _id: 'd1', text: 'first' }),
      'queries.jsonl': lines({ _id: 'q1', text: 'one' }),
      'qrels.json': '{"q1": {"d1": 1}}',
    },
  });

  const collection = await TestCollection.read(folder.path, {
    format: 'json',
  });

  assert.deepEqual(JSON.parse(collection.qrels.toJson()), {
    q1: { d1: 1 },
  });
});

void test.each(
  [
    {
      layout: { format: 'beir', split: 'dev' } as const,
      qrels: 'qrels/dev.tsv',
    },
    { layout: { format: 'json' } as const, qrels: 'qrels.json' },
  ],
  ({ layout, qrels }) =>
    test(`testCollection.write with the ${layout.format} layout writes the files that read reads back to the same collection, and a document without a title without title`, async () => {
      await using folder = await new TemporaryFiles().directory('write-');
      const collection = new TestCollection({
        corpus: new Map([
          ['d1', { title: 'One', text: 'first\nline' }],
          ['d2', { title: undefined, text: 'untitled' }],
        ]),
        queries: new Map([
          ['q1', 'one'],
          ['q2', 'two'],
        ]),
        qrels: new Qrels(
          new Map([
            ['q1', new Map([['d1', 2]])],
            [
              'q2',
              new Map([
                ['d2', 0],
                ['d1', -1],
              ]),
            ],
          ]),
        ),
      });

      await collection.write(folder.path, layout);
      const read = await TestCollection.read(folder.path, layout);

      assert.equal(
        await readFile(join(folder.path, 'corpus.jsonl'), 'utf8'),
        '{"_id":"d1","title":"One","text":"first\\nline"}\n{"_id":"d2","text":"untitled"}\n',
      );
      assert.equal(
        await readFile(join(folder.path, 'queries.jsonl'), 'utf8'),
        '{"_id":"q1","text":"one"}\n{"_id":"q2","text":"two"}\n',
      );
      assert.equal(
        await readFile(join(folder.path, qrels), 'utf8'),
        layout.format === 'beir'
          ? collection.qrels.toBeir()
          : collection.qrels.toJson(),
      );
      assert.deepEqual(read.corpus, collection.corpus);
      assert.deepEqual(read.queries, collection.queries);
      assert.deepEqual(
        JSON.parse(read.qrels.toJson()),
        JSON.parse(collection.qrels.toJson()),
      );
    }),
);

void test.each(
  [
    {
      name: 'an _id that is true',
      corpus: lines({ _id: true, text: 'x' }),
      message:
        /^Line 1 of .*corpus\.jsonl: _id is a string or a number, not true$/,
    },
    {
      name: 'a text that is missing',
      corpus: lines({ _id: 'd1' }),
      message: /^Line 1 of .*corpus\.jsonl: text is a string, not undefined$/,
    },
    {
      name: 'a title that is null',
      corpus: lines({ _id: 'd1', title: null, text: 'x' }),
      message:
        /^Line 1 of .*corpus\.jsonl: title is a string or missing, not null$/,
    },
    {
      name: 'a line that is a list',
      corpus: lines(['d1', 'x']),
      message: /^Line 1 of .*corpus\.jsonl is a JSON object, not \["d1","x"\]$/,
    },
  ],
  ({ name, corpus, message }) =>
    test(`TestCollection.read refuses ${name} with a TypeError that names the line`, async () => {
      await using folder = await new TemporaryFiles().directory('type-', {
        files: {
          'corpus.jsonl': corpus,
          'queries.jsonl': lines({ _id: 'q1', text: 'one' }),
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      await assert.rejects(
        TestCollection.read(folder.path, { format: 'beir', split: 'test' }),
        (error: unknown) =>
          error instanceof TypeError && message.test(error.message),
      );
    }),
);

test('TestCollection.read refuses a query _id that is true with a TypeError', async () => {
  await using folder = await new TemporaryFiles().directory('type-', {
    files: {
      'corpus.jsonl': lines({ _id: 'd1', text: 'x' }),
      'queries.jsonl': lines({ _id: true, text: 'one' }),
      'qrels/test.tsv': 'h\nq1\td1\t1\n',
    },
  });

  await assert.rejects(
    TestCollection.read(folder.path, { format: 'beir', split: 'test' }),
    TypeError,
  );
});

void test.each(
  [
    {
      name: 'a document _id listed twice',
      corpus: lines({ _id: 'd1', text: 'x' }, { _id: 'd1', text: 'y' }),
      queries: lines({ _id: 'q1', text: 'one' }),
      message: /^Line 2 of .*corpus\.jsonl holds the _id "d1" a second time$/,
    },
    {
      name: 'a number _id and the same _id as a string',
      corpus: lines({ _id: 1, text: 'x' }, { _id: '1', text: 'y' }),
      queries: lines({ _id: 'q1', text: 'one' }),
      message: /^Line 2 of .*corpus\.jsonl holds the _id "1" a second time$/,
    },
    {
      name: 'a query _id listed twice',
      corpus: lines({ _id: 'd1', text: 'x' }),
      queries: lines({ _id: 'q1', text: 'one' }, { _id: 'q1', text: 'two' }),
      message: /^Line 2 of .*queries\.jsonl holds the _id "q1" a second time$/,
    },
    {
      name: 'a query of the qrels that queries.jsonl lacks, on which BEIR fails',
      corpus: lines({ _id: 'd1', text: 'x' }),
      queries: lines({ _id: 'q2', text: 'two' }),
      message:
        /qrels\/test\.tsv judges the query "q1", which .*queries\.jsonl lacks$/,
    },
    {
      name: 'an empty corpus, on which BEIR fails',
      corpus: '',
      queries: lines({ _id: 'q1', text: 'one' }),
      message:
        /^The corpus of a test collection holds one document or more, not none$/,
    },
  ],
  ({ name, corpus, queries, message }) =>
    test(`TestCollection.read refuses ${name} with a RangeError`, async () => {
      await using folder = await new TemporaryFiles().directory('range-', {
        files: {
          'corpus.jsonl': corpus,
          'queries.jsonl': queries,
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      await assert.rejects(
        TestCollection.read(folder.path, { format: 'beir', split: 'test' }),
        (error: unknown) =>
          error instanceof RangeError && message.test(error.message),
      );
    }),
);

void test.each(
  [
    {
      name: 'a line of corpus.jsonl',
      corpus: '{"_id": "d1", "text": "x"}\n{"_id": "d2",\n',
      queries: lines({ _id: 'q1', text: 'one' }),
      message: /^Line 2 of .*corpus\.jsonl is not JSON/,
    },
    {
      name: 'a blank line of queries.jsonl',
      corpus: lines({ _id: 'd1', text: 'x' }),
      queries: '\n{"_id": "q1", "text": "one"}\n',
      message: /^Line 1 of .*queries\.jsonl is not JSON/,
    },
  ],
  ({ name, corpus, queries, message }) =>
    test(`TestCollection.read refuses ${name} that is not JSON with a SyntaxError that names it`, async () => {
      await using folder = await new TemporaryFiles().directory('syntax-', {
        files: {
          'corpus.jsonl': corpus,
          'queries.jsonl': queries,
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      await assert.rejects(
        TestCollection.read(folder.path, { format: 'beir', split: 'test' }),
        (error: unknown) =>
          error instanceof SyntaxError && message.test(error.message),
      );
    }),
);

test('TestCollection.read refuses a qrels.json that is not JSON with a SyntaxError', async () => {
  await using folder = await new TemporaryFiles().directory('syntax-', {
    files: {
      'corpus.jsonl': lines({ _id: 'd1', text: 'x' }),
      'queries.jsonl': lines({ _id: 'q1', text: 'one' }),
      'qrels.json': '{"q1": ',
    },
  });

  await assert.rejects(
    TestCollection.read(folder.path, { format: 'json' }),
    SyntaxError,
  );
});

test('TestCollection.read gives the fs error of a missing file, unwrapped', async () => {
  await using folder = await new TemporaryFiles().directory('missing-', {
    files: {
      'corpus.jsonl': lines({ _id: 'd1', text: 'x' }),
      'queries.jsonl': lines({ _id: 'q1', text: 'one' }),
      'qrels/test.tsv': 'h\nq1\td1\t1\n',
    },
  });

  await assert.rejects(
    TestCollection.read(folder.path, { format: 'beir', split: 'dev' }),
    (error: unknown) =>
      Error.isError(error) &&
      'code' in error &&
      error.code === 'ENOENT' &&
      'path' in error &&
      error.path === join(folder.path, 'qrels', 'dev.tsv'),
  );
});

void test.each(
  [
    {
      layout: { format: 'beir', split: 'test' } as const,
      file: 'qrels/test.tsv',
      text: 'query-id\tcorpus-id\tscore\r\nq2\t7\t1\r\nq1\td1\t2\r\n',
      qrels: Qrels.fromBeir,
    },
    {
      layout: { format: 'json' } as const,
      file: 'qrels.json',
      text: '{"q2": {"7": 1}, "q1": {"d1": 2}}',
      qrels: Qrels.fromJson,
    },
  ],
  ({ layout, file, text, qrels }) =>
    test(`TestCollection.fromBeir gives the collection that read gives from the same texts in a folder with the ${layout.format} layout`, async () => {
      const corpus =
        '{"_id": "d1", "title": "One", "text": "first", "metadata": {"a": 1}}\r\n' +
        '{"_id": 7, "text": "untitled"}\r\n';
      const queries = lines(
        { _id: 'q1', text: 'one', metadata: {} },
        { _id: 'q2', text: 'two' },
        { _id: 'q3', text: 'not judged' },
      );
      await using folder = await new TemporaryFiles().directory('texts-', {
        files: {
          'corpus.jsonl': corpus,
          'queries.jsonl': queries,
          [file]: text,
        },
      });

      const parsed = TestCollection.fromBeir({
        corpus,
        queries,
        qrels: qrels(text),
      });
      const read = await TestCollection.read(folder.path, layout);

      assert.deepEqual(parsed.corpus, read.corpus);
      assert.deepEqual([...parsed.queries], [...read.queries]);
      assert.equal(parsed.qrels.toJson(), read.qrels.toJson());
    }),
);

void test.each(
  [
    {
      name: 'a corpus line that is not JSON',
      corpus: '{"_id": "d1", "text": "x"}\n{"_id": "d2",\n',
      queries: lines({ _id: 'q1', text: 'one' }),
      error: SyntaxError,
      message: 'Line 2 of the corpus is not JSON: "{\\"_id\\": \\"d2\\","',
    },
    {
      name: 'a title that is null',
      corpus: lines({ _id: 'd1', title: null, text: 'x' }),
      queries: lines({ _id: 'q1', text: 'one' }),
      error: TypeError,
      message: 'Line 1 of the corpus: title is a string or missing, not null',
    },
    {
      name: 'a query line that is a list',
      corpus: lines({ _id: 'd1', text: 'x' }),
      queries: lines(['q1', 'one']),
      error: TypeError,
      message: 'Line 1 of the queries is a JSON object, not ["q1","one"]',
    },
    {
      name: 'a query _id listed twice',
      corpus: lines({ _id: 'd1', text: 'x' }),
      queries: lines({ _id: 'q1', text: 'one' }, { _id: 'q1', text: 'two' }),
      error: RangeError,
      message: 'Line 2 of the queries holds the _id "q1" a second time',
    },
    {
      name: 'a query of the qrels that the queries lack, on which BEIR fails',
      corpus: lines({ _id: 'd1', text: 'x' }),
      queries: lines({ _id: 'q2', text: 'two' }),
      error: RangeError,
      message: 'The qrels judge the query "q1", which the queries lack',
    },
  ],
  ({ name, corpus, queries, error, message }) =>
    test(`TestCollection.fromBeir refuses ${name} with an error that names the part`, () => {
      const qrels = Qrels.fromBeir('h\nq1\td1\t1\n');

      assert.throws(() => TestCollection.fromBeir({ corpus, queries, qrels }), {
        name: error.name,
        message,
      });
    }),
);

void test.each(
  [
    {
      name: 'an empty corpus',
      corpus: new Map(),
      queries: new Map([['q1', 'one']]),
      message:
        /^The corpus of a test collection holds one document or more, not none$/,
    },
    {
      name: 'a query of the qrels with no text',
      corpus: new Map([['d1', { title: undefined, text: 'x' }]]),
      queries: new Map(),
      message: /judge the query "q1", which its queries lack$/,
    },
    {
      name: 'a query that the qrels do not judge',
      corpus: new Map([['d1', { title: undefined, text: 'x' }]]),
      queries: new Map([
        ['q1', 'one'],
        ['q2', 'two'],
      ]),
      message: /holds the query "q2", which its qrels do not judge$/,
    },
  ],
  ({ name, corpus, queries, message }) =>
    test(`new TestCollection refuses ${name} with a RangeError`, () => {
      const qrels = new Qrels(new Map([['q1', new Map([['d1', 1]])]]));

      assert.throws(
        () => new TestCollection({ corpus, queries, qrels }),
        (error: unknown) =>
          error instanceof RangeError && message.test(error.message),
      );
    }),
);
