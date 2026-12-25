import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  BeirLayout,
  BeirQrels,
  JsonQrels,
  JsonQrelsLayout,
  MemoryCorpus,
  Qrels,
  RefusedDataError,
  TestCollection,
} from './index.ts';

const lines = (...rows: readonly unknown[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join('');

test('beirLayout.read reads a BEIR folder as BEIR does: an optional title, other fields ignored, a number _id as its string, CRLF lines, and only the queries of the qrels, in their order', async () => {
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

  const collection = await new BeirLayout({ split: 'test' }).read(
    new DirFileSystem(folder.path),
  );

  assert.deepEqual(await Array.fromAsync(collection.corpus), [
    ['d1', { title: 'One', text: 'first' }],
    ['7', { title: undefined, text: 'untitled' }],
  ]);
  assert.deepEqual(
    [...collection.queries],
    [
      ['q2', 'two'],
      ['q1', 'one'],
    ],
  );
  assert.deepEqual(JSON.parse(new JsonQrels().stringify(collection.qrels)), {
    q2: { '7': 1 },
    q1: { d1: 2 },
  });
});

test('jsonQrelsLayout.read reads qrels.json in place of the TSV', async () => {
  await using folder = await new TemporaryFiles().directory('json-', {
    files: {
      'corpus.jsonl': lines({ _id: 'd1', text: 'first' }),
      'queries.jsonl': lines({ _id: 'q1', text: 'one' }),
      'qrels.json': '{"q1": {"d1": 1}}',
    },
  });

  const collection = await new JsonQrelsLayout().read(
    new DirFileSystem(folder.path),
  );

  assert.deepEqual(JSON.parse(new JsonQrels().stringify(collection.qrels)), {
    q1: { d1: 1 },
  });
});

void test.each(
  [
    {
      name: 'beirLayout',
      layout: new BeirLayout({ split: 'dev' }),
      qrels: 'qrels/dev.tsv',
      format: new BeirQrels(),
    },
    {
      name: 'jsonQrelsLayout',
      layout: new JsonQrelsLayout(),
      qrels: 'qrels.json',
      format: new JsonQrels(),
    },
  ],
  ({ name, layout, qrels, format }) =>
    test(`${name}.write writes the files that read reads back to the same corpus, queries and qrels, and a document without a title without title`, async () => {
      await using folder = await new TemporaryFiles().directory('write-');
      const collection = new TestCollection({
        corpus: new MemoryCorpus(
          new Map([
            ['d1', { title: 'One', text: 'first\nline' }],
            ['d2', { title: undefined, text: 'untitled' }],
          ]),
        ),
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
        ignoreIdenticalIds: false,
      });

      await layout.write(collection, folder.path);
      const read = await layout.read(new DirFileSystem(folder.path));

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
        format.stringify(collection.qrels),
      );
      assert.deepEqual(
        await Array.fromAsync(read.corpus),
        await Array.fromAsync(collection.corpus),
      );
      assert.deepEqual(read.queries, collection.queries);
      assert.deepEqual(
        JSON.parse(new JsonQrels().stringify(read.qrels)),
        JSON.parse(new JsonQrels().stringify(collection.qrels)),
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
    test(`beirLayout.read refuses ${name} with a RefusedDataError that names the line`, async () => {
      await using folder = await new TemporaryFiles().directory('type-', {
        files: {
          'corpus.jsonl': corpus,
          'queries.jsonl': lines({ _id: 'q1', text: 'one' }),
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      await assert.rejects(
        new BeirLayout({ split: 'test' }).read(new DirFileSystem(folder.path)),
        (error: unknown) =>
          error instanceof RefusedDataError && message.test(error.message),
      );
    }),
);

void test.each(
  [
    {
      name: 'a query _id that is true',
      queries: lines({ _id: true, text: 'one' }),
      message:
        /^Line 1 of .*queries\.jsonl: _id is a string or a number, not true$/,
    },
    {
      name: 'a query line that is a list',
      queries: lines(['q1', 'one']),
      message:
        /^Line 1 of .*queries\.jsonl is a JSON object, not \["q1","one"\]$/,
    },
  ],
  ({ name, queries, message }) =>
    test(`beirLayout.read refuses ${name} with a RefusedDataError that names the line`, async () => {
      await using folder = await new TemporaryFiles().directory('type-', {
        files: {
          'corpus.jsonl': lines({ _id: 'd1', text: 'x' }),
          'queries.jsonl': queries,
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      await assert.rejects(
        new BeirLayout({ split: 'test' }).read(new DirFileSystem(folder.path)),
        (error: unknown) =>
          error instanceof RefusedDataError && message.test(error.message),
      );
    }),
);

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
  ],
  ({ name, corpus, queries, message }) =>
    test(`beirLayout.read refuses ${name} with a RefusedDataError`, async () => {
      await using folder = await new TemporaryFiles().directory('range-', {
        files: {
          'corpus.jsonl': corpus,
          'queries.jsonl': queries,
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      await assert.rejects(
        new BeirLayout({ split: 'test' }).read(new DirFileSystem(folder.path)),
        (error: unknown) =>
          error instanceof RefusedDataError && message.test(error.message),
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
    test(`beirLayout.read refuses ${name} that is not JSON with a RefusedDataError that names it`, async () => {
      await using folder = await new TemporaryFiles().directory('syntax-', {
        files: {
          'corpus.jsonl': corpus,
          'queries.jsonl': queries,
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      await assert.rejects(
        new BeirLayout({ split: 'test' }).read(new DirFileSystem(folder.path)),
        (error: unknown) =>
          error instanceof RefusedDataError && message.test(error.message),
      );
    }),
);

test('jsonQrelsLayout.read refuses a qrels.json that is not JSON with a RefusedDataError that names the file', async () => {
  await using folder = await new TemporaryFiles().directory('syntax-', {
    files: {
      'corpus.jsonl': lines({ _id: 'd1', text: 'x' }),
      'queries.jsonl': lines({ _id: 'q1', text: 'one' }),
      'qrels.json': '{"q1": ',
    },
  });

  await assert.rejects(
    new JsonQrelsLayout().read(new DirFileSystem(folder.path)),
    (error: unknown) =>
      error instanceof RefusedDataError &&
      error.message.startsWith('qrels.json is not JSON: ') &&
      error.cause instanceof SyntaxError,
  );
});

void test.each(
  [
    {
      name: 'an empty corpus',
      corpus: new MemoryCorpus(new Map()),
      queries: new Map([['q1', 'one']]),
      message:
        /^The corpus of a test collection holds one document or more, not none$/,
    },
    {
      name: 'a query of the qrels with no text',
      corpus: new MemoryCorpus(
        new Map([['d1', { title: undefined, text: 'x' }]]),
      ),
      queries: new Map(),
      message: /judge the query "q1", which its queries lack$/,
    },
    {
      name: 'a query that the qrels do not judge',
      corpus: new MemoryCorpus(
        new Map([['d1', { title: undefined, text: 'x' }]]),
      ),
      queries: new Map([
        ['q1', 'one'],
        ['q2', 'two'],
      ]),
      message: /holds the query "q2", which its qrels do not judge$/,
    },
  ],
  ({ name, corpus, queries, message }) =>
    test(`new TestCollection refuses ${name} with a RefusedDataError`, () => {
      const qrels = new Qrels(new Map([['q1', new Map([['d1', 1]])]]));

      assert.throws(
        () =>
          new TestCollection({
            corpus,
            queries,
            qrels,
            ignoreIdenticalIds: false,
          }),
        (error: unknown) =>
          error instanceof RefusedDataError && message.test(error.message),
      );
    }),
);

test('new TestCollection refuses a judged document that the corpus lacks with a RefusedDataError that names the query and the document', () => {
  // Arrange
  const parts = {
    corpus: new MemoryCorpus(
      new Map([['d1', { title: undefined, text: 'x' }]]),
    ),
    queries: new Map([['q1', 'one']]),
    qrels: new Qrels(
      new Map([
        [
          'q1',
          new Map([
            ['d1', 0],
            ['d9', 1],
          ]),
        ],
      ]),
    ),
  };

  // Act
  const build = () =>
    new TestCollection({ ...parts, ignoreIdenticalIds: false });

  // Assert
  assert.throws(
    build,
    (error: unknown) =>
      error instanceof RefusedDataError &&
      /^The qrels of the test collection judge the document "d9" for the query "q1", which its corpus lacks$/.test(
        error.message,
      ),
  );
});

void test.each(
  [
    {
      name: 'the grades 1 and 0',
      grades: { d1: 1, d2: 0 },
      ignoreIdenticalIds: true,
    },
    {
      name: 'the grades 3 and -1',
      grades: { d1: 3, d2: -1 },
      ignoreIdenticalIds: false,
    },
  ] satisfies readonly {
    name: string;
    grades: Readonly<Record<string, number>>;
    ignoreIdenticalIds: boolean;
  }[],
  ({ name, grades, ignoreIdenticalIds }) =>
    test(`new TestCollection holds ${name} and its ignoreIdenticalIds as given`, () => {
      // Arrange
      const qrels = new Qrels(
        new Map([['q1', new Map(Object.entries(grades))]]),
      );

      // Act
      const collection = new TestCollection({
        corpus: new MemoryCorpus(
          new Map([
            ['d1', { title: undefined, text: 'x' }],
            ['d2', { title: undefined, text: 'y' }],
          ]),
        ),
        queries: new Map([['q1', 'one']]),
        qrels,
        ignoreIdenticalIds,
      });

      // Assert
      assert.deepEqual(
        {
          grades: collection.qrels.case('q1').expected,
          ignoreIdenticalIds: collection.ignoreIdenticalIds,
        },
        {
          grades: new Map(Object.entries(grades)),
          ignoreIdenticalIds,
        },
      );
    }),
);
