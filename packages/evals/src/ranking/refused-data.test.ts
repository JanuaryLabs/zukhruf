import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { DirFileSystem, type FileSystem, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { RefusedDataError as RefusedCardError } from '../hugging-face/index.ts';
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

const lines = (...rows: readonly unknown[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join('');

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
];

const refusals = [
  {
    refusal: 'a row that is not JSON',
    corpus: '{"_id":\n',
    message: /^Line 1 of corpus\.jsonl is not JSON: /,
  },
  {
    refusal: 'a row that is not an object',
    corpus: '["d1"]\n',
    message: /^Line 1 of corpus\.jsonl is a JSON object, not \["d1"\]$/,
  },
  {
    refusal: 'a text that is a number',
    corpus: lines({ _id: 'd1', text: 7 }),
    message: /^Line 1 of corpus\.jsonl: text is a string, not 7$/,
  },
  {
    refusal: 'an id listed twice',
    corpus: lines({ _id: 'd1', text: 'x' }, { _id: 'd1', text: 'y' }),
    message: /^Line 2 of corpus\.jsonl holds the .* "d1" a second time$/,
  },
  {
    refusal: 'a corpus with no document',
    corpus: '',
    message: /^The corpus of a test collection holds one document or more/,
  },
  {
    refusal: 'a judged document that the corpus lacks',
    corpus: lines({ _id: 'd2', text: 'x' }),
    message: /judge the document "d1" for the query "q1", which its corpus/,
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

void test.each(
  [
    { refusal: 'a grade that is text', qrels: '{"q1": {"d1": "1"}}' },
    { refusal: 'a grade of 1.5', qrels: '{"q1": {"d1": 1.5}}' },
    { refusal: 'no query', qrels: '{}' },
  ],
  ({ refusal, qrels }) =>
    test(`jsonQrelsLayout.read refuses a qrels.json with ${refusal} with a RefusedDataError`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('qrels-', {
        files: { ...TOPICS, 'qrels.json': qrels },
      });

      // Act
      const read = new JsonQrelsLayout().read(new DirFileSystem(folder.path));

      // Assert
      await assert.rejects(read, RefusedDataError);
    }),
);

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
      message: /^Line 1 of the TREC run has 6 fields or more/,
    },
    {
      name: 'jsonLinesRun',
      parse: () => jsonLinesRun.parse('q1 Q0 d1\n', { name: 'r' }),
      message: /^Line 1 of .* is not JSON: /,
    },
    {
      name: 'trecRes',
      parse: () => new TrecRes().parse('MRR q1\n'),
      message: /^Line 1 of the trec_eval -q scores has 3 fields/,
    },
    {
      name: 'jsonVerdicts',
      parse: () => new JsonVerdicts().parse('[]'),
      message: /^\$ of the verdicts JSON is an object, not \[\]$/,
    },
    {
      name: 'jsonDecision',
      parse: () => new JsonDecision().parse('[]'),
      message: /^\$ of the decision JSON is an object, not \[\]$/,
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
      prefix: 'The verdicts JSON is not JSON: ',
    },
    {
      name: 'jsonDecision',
      format: new JsonDecision(),
      prefix: 'The decision JSON is not JSON: ',
    },
  ],
  ({ name, format, prefix }) =>
    test(`${name}.parse refuses text that is not JSON with the message of its SyntaxError, which is the cause`, () => {
      assert.throws(
        () => format.parse('{"a": '),
        (error: unknown) => {
          assert.ok(error instanceof RefusedDataError);
          assert.ok(error.cause instanceof SyntaxError);
          assert.equal(error.message, prefix + error.cause.message);
          return true;
        },
      );
    }),
);

test('./ranking and ./hugging-face export one RefusedDataError', () => {
  assert.equal(RefusedCardError, RefusedDataError);
});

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
          `The split "train" of the config "corpus" names "${path}": a path is relative to the folder of README.md, with no empty, "." or ".." part`,
        );
        return true;
      });
    }),
);
