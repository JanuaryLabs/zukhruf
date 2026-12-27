import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { DirFileSystem, type FileSystem, TemporaryFiles } from '@zukhruf/fs';
import { RefusedCardError } from '@zukhruf/hugging-face';
import { test } from '@zukhruf/parameterized-test';

import { lines } from '../testing/lines.ts';
import {
  BeirLayout,
  HfDatasetLayout,
  JsonDecision,
  JsonLinesRun,
  JsonQrelsLayout,
  JsonVerdicts,
  RefusedDataError,
  TestCollection,
  TrecRes,
  TrecRun,
} from './index.ts';

const TOPICS = {
  'corpus.jsonl': lines({ _id: 'd1', text: 'first' }),
  'queries.jsonl': lines({ _id: 'q1', text: 'one' }),
};

// Each layout with a folder that it reads, whose files each case changes.
const layouts = [
  {
    name: 'beirLayout',
    layout: new BeirLayout({ split: 'test' }),
    files: { ...TOPICS, 'qrels/test.tsv': 'h\nq1\td1\t1\n' },
  },
  {
    name: 'jsonQrelsLayout',
    layout: new JsonQrelsLayout(),
    files: { ...TOPICS, 'qrels.json': '{"q1": {"d1": 1}}' },
  },
  {
    name: 'hfDatasetLayout',
    layout: new HfDatasetLayout({ split: 'test' }),
    files: {
      ...TOPICS,
      'README.md': `---
configs:
- config_name: corpus
  data_files: corpus.jsonl
- config_name: queries
  data_files: queries.jsonl
- config_name: default
  data_files:
  - split: test
    path: qrels.jsonl
---
`,
      'qrels.jsonl': lines({ 'query-id': 'q1', 'corpus-id': 'd1', score: 1 }),
    },
  },
] as const;

const refusals = [
  {
    refusal: 'a row that is not JSON',
    corpus: '{"_id":\n',
    message: /^corpus\.jsonl: line 1: not JSON: /,
  },
  {
    refusal: 'a row that is not an object',
    corpus: '["d1"]\n',
    message: /^corpus\.jsonl: line 1: a line is a JSON object, not \["d1"\]$/,
  },
  {
    refusal: 'a text that is a number',
    corpus: lines({ _id: 'd1', text: 7 }),
    message: /^corpus\.jsonl: line 1: text is a string, not 7$/,
  },
  {
    refusal: 'an empty id',
    corpus: lines({ _id: 'd1', text: 'x' }, { _id: '', text: 'y' }),
    message:
      /^corpus\.jsonl: line 2: _id is a non-empty string or a number, not ""$/,
  },
  {
    refusal: 'an id listed twice',
    corpus: lines({ _id: 'd1', text: 'x' }, { _id: 'd1', text: 'y' }),
    message: /^corpus\.jsonl: line 2: the .* "d1" is listed a second time$/,
  },
  {
    refusal: 'a corpus with no document',
    corpus: '',
    message:
      /^the corpus of a test collection holds one document or more, not none$/,
  },
  {
    refusal: 'a judged document that the corpus lacks',
    corpus: lines({ _id: 'd2', text: 'x' }),
    message:
      /^the qrels of the test collection judge the document "d1" for the query "q1", which its corpus lacks$/,
  },
];

void test.each(
  layouts.flatMap((layout) =>
    refusals.map((refusal) => ({ ...layout, ...refusal })),
  ),
  ({ name, layout, files, refusal, corpus, message }) =>
    test(`a test collection of ${name}.read refuses ${refusal} with a RefusedDataError, which report calls operational`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('refused-', {
        files: { ...files, 'corpus.jsonl': corpus },
      });

      // Act
      const load = async () =>
        new TestCollection({
          ...(await layout.read(new DirFileSystem(folder.path))),
          ignoreIdenticalIds: false,
        });

      // Assert
      await assert.rejects(load, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.match(error.message, message);
        assert.equal(report(error).kind, 'operational');
        return true;
      });
    }),
);

void test.each(layouts, ({ name, layout, files }) =>
  test(`${name}.read refuses a query with an empty id with a RefusedDataError that names the line`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('refused-', {
      files: {
        ...files,
        'queries.jsonl': lines(
          { _id: 'q1', text: 'one' },
          { _id: '', text: 'two' },
        ),
      },
    });

    // Act
    const read = layout.read(new DirFileSystem(folder.path));

    // Assert
    await assert.rejects(
      read,
      new RefusedDataError(
        'queries.jsonl: line 2: _id is a non-empty string or a number, not ""',
      ),
    );
  }),
);

const [beir, json, huggingFace] = layouts;

void test.each(
  [
    {
      ...beir,
      refusal: 'a grade that is no whole number',
      qrels: { 'qrels/test.tsv': 'h\nq1\td1\thigh\n' },
      message:
        'qrels/test.tsv: line 2: the grade of "d1" is a whole number, not "high"',
    },
    {
      ...beir,
      refusal: 'no row',
      qrels: { 'qrels/test.tsv': 'h\n' },
      message: 'qrels/test.tsv: the qrels hold one query or more, not none',
    },
    {
      ...json,
      refusal: 'a list in place of the queries',
      qrels: { 'qrels.json': '[]' },
      message: 'qrels.json: the qrels are an object of queries, not []',
    },
    {
      ...json,
      refusal: 'a grade that is text',
      qrels: { 'qrels.json': '{"q1": {"d1": "1"}}' },
      message:
        'qrels.json: the grade of "d1" for the query "q1" is a whole number, not "1"',
    },
    {
      ...json,
      refusal: 'a grade of 1.5',
      qrels: { 'qrels.json': '{"q1": {"d1": 1.5}}' },
      message:
        'qrels.json: the grade of "d1" for the query "q1" is a whole number, not 1.5',
    },
    {
      ...json,
      refusal: 'no query',
      qrels: { 'qrels.json': '{}' },
      message: 'qrels.json: the qrels hold one query or more, not none',
    },
    {
      ...huggingFace,
      refusal: 'no row',
      qrels: { 'qrels.jsonl': '' },
      message: 'qrels.jsonl: the qrels hold one query or more, not none',
    },
    {
      ...huggingFace,
      refusal: 'a grade that is no whole number',
      qrels: {
        'qrels.jsonl': lines({
          'query-id': 'q1',
          'corpus-id': 'd1',
          score: 'high',
        }),
      },
      message:
        'qrels.jsonl: line 1: the grade of "d1" is a whole number, not "high"',
    },
    {
      ...huggingFace,
      refusal: 'an empty document id',
      qrels: {
        'qrels.jsonl': lines({ 'query-id': 'q1', 'corpus-id': '', score: 1 }),
      },
      message:
        'qrels.jsonl: line 1: corpus-id is a non-empty string or a number, not ""',
    },
  ],
  ({ name, layout, files, refusal, qrels, message }) =>
    test(`${name}.read refuses a qrels file with ${refusal} with a RefusedDataError that names the file`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('qrels-', {
        files: { ...files, ...qrels },
      });

      // Act
      const read = layout.read(new DirFileSystem(folder.path));

      // Assert
      await assert.rejects(read, new RefusedDataError(message));
    }),
);

test('jsonQrelsLayout.read refuses a qrels.json that is not JSON with a RefusedDataError that starts with the name of the file and has the error of JSON.parse as its cause', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('qrels-', {
    files: { ...TOPICS, 'qrels.json': '{"q1": ' },
  });

  // Act
  const read = new JsonQrelsLayout().read(new DirFileSystem(folder.path));

  // Assert
  await assert.rejects(read, (error: unknown) => {
    assert.ok(error instanceof RefusedDataError);
    assert.ok(error.cause instanceof SyntaxError);
    assert.equal(error.message, `qrels.json: not JSON: ${error.cause.message}`);
    return true;
  });
});

test('jsonQrelsLayout.read refuses a qrels.json whose refusal has no cause with a RefusedDataError that has none either', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('qrels-', {
    files: { ...TOPICS, 'qrels.json': '[]' },
  });

  // Act
  const read = new JsonQrelsLayout().read(new DirFileSystem(folder.path));

  // Assert
  await assert.rejects(read, (error: unknown) => {
    assert.ok(error instanceof RefusedDataError);
    assert.equal('cause' in error, false);
    return true;
  });
});

void test.each(layouts, ({ name, layout }) =>
  test(`${name}.read rejects with the error of a file system that cannot open a file, as it is`, async () => {
    // Arrange: fetch rejects with this TypeError when there is no network.
    const failure = new TypeError('fetch failed');
    const offline: FileSystem = {
      open: () => Promise.reject(failure),
      readDir: () => Promise.reject(failure),
      snapshot: () => Promise.reject(failure),
    };

    // Act
    const read = layout.read(offline);

    // Assert
    await assert.rejects(read, (error: unknown) => error === failure);
  }),
);

test('get of a corpus rejects with the error of a file system that can no longer open the file, as it is', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('offline-', {
    files: TOPICS,
  });
  const files = new DirFileSystem(folder.path);
  const failure = new TypeError('fetch failed');
  let isOnline = true;
  const { corpus } = await new BeirLayout({ split: 'test' }).readTopics({
    open: (name) => (isOnline ? files.open(name) : Promise.reject(failure)),
    readDir: (name) => files.readDir(name),
    snapshot: () => files.snapshot(),
  });
  isOnline = false;

  // Act
  const get = corpus.get('d1');

  // Assert
  await assert.rejects(get, (error: unknown) => error === failure);
});

const jsonLinesRun = new JsonLinesRun({
  query: 'query',
  documents: 'top',
  document: 'id',
  score: 'score',
});

void test.each(
  [
    {
      name: 'trecRun',
      parse: () => new TrecRun().parse('q1 Q0 d1\n', { name: 'r' }),
      message: /^line 1: a line of a TREC run has 6 fields or more/,
    },
    {
      name: 'jsonLinesRun',
      parse: () => jsonLinesRun.parse('q1 Q0 d1\n', { name: 'r' }),
      message: /^line 1: not JSON: /,
    },
    {
      name: 'trecRes',
      parse: () => new TrecRes().parse('MRR q1\n'),
      message: /^line 1: a line of trec_eval -q scores has 3 fields/,
    },
    {
      name: 'jsonVerdicts',
      parse: () => new JsonVerdicts().parse('[]'),
      message: /^\$ is an object, not \[\]$/,
    },
    {
      name: 'jsonDecision',
      parse: () => new JsonDecision().parse('[]'),
      message: /^\$ is an object, not \[\]$/,
    },
  ],
  ({ name, parse, message }) =>
    test(`${name}.parse refuses a bad file with a RefusedDataError, which report calls operational`, () => {
      assert.throws(parse, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.match(error.message, message);
        assert.equal(report(error).kind, 'operational');
        return true;
      });
    }),
);

void test.each(
  [
    {
      name: 'jsonVerdicts',
      format: new JsonVerdicts(),
    },
    {
      name: 'jsonDecision',
      format: new JsonDecision(),
    },
  ],
  ({ name, format }) =>
    test(`${name}.parse refuses text that is not JSON with the message of its SyntaxError, which is the cause`, () => {
      assert.throws(
        () => format.parse('{"a": '),
        (error: unknown) => {
          assert.ok(error instanceof RefusedDataError);
          assert.ok(error.cause instanceof SyntaxError);
          assert.equal(error.message, `not JSON: ${error.cause.message}`);
          return true;
        },
      );
    }),
);

const PATHS = [
  './corpus.jsonl',
  '../corpus.jsonl',
  '/a/corpus.jsonl',
  'a//corpus.jsonl',
  './*.jsonl',
];

void test.each(
  PATHS.map((path) => ({ path })),
  ({ path }) =>
    test(`hfDatasetLayout.readTopics refuses a card that names ${path} with a RefusedDataError`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('paths-', {
        files: {
          ...TOPICS,
          'README.md': `---
configs:
- config_name: corpus
  data_files: "${path}"
- config_name: queries
  data_files: queries.jsonl
---
`,
        },
      });

      // Act
      const read = new HfDatasetLayout({ split: 'test' }).readTopics(
        new DirFileSystem(folder.path),
      );

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.equal(
          error.message,
          `The config "corpus" of README.md names "${path}": a path is relative to the root of the dataset, with no empty, "." or ".." part and no lone surrogate`,
        );
        assert.ok(error.cause instanceof RefusedCardError);
        return true;
      });
    }),
);
