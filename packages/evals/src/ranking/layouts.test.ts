import assert from 'node:assert/strict';
import { type FileHandle, readdir } from 'node:fs/promises';

import {
  type DirEntry,
  DirFileSystem,
  FileNotFoundError,
  type FileSystem,
  TemporaryFiles,
} from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { BeirLayout, JsonQrelsLayout, MemoryCorpus, Topics } from './index.ts';

// A folder as a file system that keeps each handle that it gives and each
// error that an open rejects with, so a test can see whether the layout
// closed them and passed the error on.
class WatchedFileSystem implements FileSystem {
  readonly handles: FileHandle[] = [];
  readonly failures: unknown[] = [];
  readonly #folder: DirFileSystem;

  constructor(root: string) {
    this.#folder = new DirFileSystem(root);
  }

  async open(name: string): Promise<FileHandle> {
    try {
      const handle = await this.#folder.open(name);
      this.handles.push(handle);
      return handle;
    } catch (error) {
      this.failures.push(error);
      throw error;
    }
  }

  readDir(name: string): Promise<readonly DirEntry[]> {
    return this.#folder.readDir(name);
  }

  snapshot(): Promise<string> {
    return this.#folder.snapshot();
  }
}

void test.each(
  [
    {
      layout: new BeirLayout({ split: 'dev' }),
      json: '{"format":"beir","split":"dev"}',
    },
    { layout: new JsonQrelsLayout(), json: '{"format":"json"}' },
  ],
  ({ layout, json }) =>
    test(`JSON.stringify of a layout gives its description ${json}`, () => {
      // Act
      const described = JSON.stringify(layout);

      // Assert
      assert.equal(described, json);
    }),
);

void test.each(
  [
    {
      name: 'beirLayout',
      layout: new BeirLayout({ split: 'test' }),
      qrels: { 'qrels/test.tsv': 'h\nq1\td1\t1\n' },
    },
    {
      name: 'jsonQrelsLayout',
      layout: new JsonQrelsLayout(),
      qrels: { 'qrels.json': '{"q1": {"d1": 1}}' },
    },
  ],
  ({ name, layout, qrels }) =>
    test(`${name}.read closes each file that it opened once it has read them`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('closed-', {
        files: {
          'corpus.jsonl': '{"_id": "d1", "text": "x"}\n',
          'queries.jsonl': '{"_id": "q1", "text": "one"}\n',
          ...qrels,
        },
      });
      const fileSystem = new WatchedFileSystem(folder.path);

      // Act
      await layout.read(fileSystem);

      // Assert
      assert.equal(fileSystem.handles.length, 3);
      assert.deepEqual(
        fileSystem.handles.map(({ fd }) => fd),
        [-1, -1, -1],
      );
    }),
);

void test.each(
  [
    {
      name: 'beirLayout',
      layout: new BeirLayout({ split: 'dev' }),
      qrels: { 'qrels/dev.tsv': 'h\nq1\td1\t1\n' },
    },
    {
      name: 'jsonQrelsLayout',
      layout: new JsonQrelsLayout(),
      qrels: { 'qrels.json': '{"q1": {"d1": 1}}' },
    },
  ],
  ({ name, layout, qrels }) =>
    test(`${name}.read closes the files that the other opens gave when queries.jsonl is missing, and rejects with the FileNotFoundError of the file system`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('missing-', {
        files: { 'corpus.jsonl': '{"_id": "d1", "text": "x"}\n', ...qrels },
      });
      const fileSystem = new WatchedFileSystem(folder.path);

      // Act
      const read = layout.read(fileSystem);

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.equal(error, fileSystem.failures[0]);
        return true;
      });
      assert.equal(fileSystem.handles.length, 2);
      assert.deepEqual(
        fileSystem.handles.map(({ fd }) => fd),
        [-1, -1],
      );
    }),
);

void test.each(
  [
    { layout: new BeirLayout({ split: 'dev' }), missing: 'qrels/dev.tsv' },
    { layout: new JsonQrelsLayout(), missing: 'qrels.json' },
  ],
  ({ layout, missing }) =>
    test(`read of a folder with no ${missing} rejects with the FileNotFoundError that names it`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('missing-', {
        files: {
          'corpus.jsonl': '{"_id": "d1", "text": "x"}\n',
          'queries.jsonl': '{"_id": "q1", "text": "one"}\n',
          'qrels/test.tsv': 'h\nq1\td1\t1\n',
        },
      });

      // Act
      const read = layout.read(new DirFileSystem(folder.path));

      // Assert
      await assert.rejects(read, (error: unknown) => {
        assert.ok(error instanceof FileNotFoundError);
        assert.equal(error.path, missing);
        assert.equal(error.root, folder.path);
        return true;
      });
    }),
);

void test.each(
  [
    { name: 'beirLayout', layout: new BeirLayout({ split: 'test' }) },
    { name: 'jsonQrelsLayout', layout: new JsonQrelsLayout() },
  ],
  ({ name, layout }) =>
    test(`${name}.readTopics of a folder with no qrels file gives the corpus and every query in the order of queries.jsonl, and closes the two files it opened`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('topics-', {
        files: {
          'corpus.jsonl': '{"_id": "d1", "text": "x"}\n',
          'queries.jsonl':
            '{"_id": "q2", "text": "two"}\n{"_id": 1, "text": "one"}\n',
        },
      });
      const fileSystem = new WatchedFileSystem(folder.path);

      // Act
      const topics = await layout.readTopics(fileSystem);

      // Assert
      assert.deepEqual(
        fileSystem.handles.map(({ fd }) => fd),
        [-1, -1],
      );
      assert.deepEqual(
        {
          corpus: await Array.fromAsync(topics.corpus),
          queries: topics.queries,
        },
        {
          corpus: [['d1', { title: undefined, text: 'x' }]],
          queries: new Map([
            ['q2', 'two'],
            ['1', 'one'],
          ]),
        },
      );
    }),
);

void test.each(
  [
    { name: 'beirLayout', layout: new BeirLayout({ split: 'test' }) },
    { name: 'jsonQrelsLayout', layout: new JsonQrelsLayout() },
  ],
  ({ name, layout }) =>
    test(`${name}.write of topics with no qrels writes corpus.jsonl and queries.jsonl, which readTopics reads back with every query, and no qrels file`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('topics-');
      const topics = new Topics({
        corpus: new MemoryCorpus(
          new Map([
            ['d1', { title: 'One', text: 'x' }],
            ['d2', { title: undefined, text: 'y' }],
          ]),
        ),
        queries: new Map([
          ['q2', 'two'],
          ['q1', 'one'],
        ]),
        ignoreIdenticalIds: false,
      });

      // Act
      await layout.write(topics, folder.path);

      // Assert
      const read = await layout.readTopics(new DirFileSystem(folder.path));
      assert.deepEqual(
        {
          corpus: await Array.fromAsync(read.corpus),
          queries: read.queries,
        },
        {
          corpus: await Array.fromAsync(topics.corpus),
          queries: topics.queries,
        },
      );
      assert.deepEqual(
        (await readdir(folder.path, { recursive: true })).toSorted(),
        ['corpus.jsonl', 'queries.jsonl'],
      );
    }),
);
