import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  BeirLayout,
  MemoryCorpus,
  RefusedDataError,
  Topics,
  type TopicsData,
} from './index.ts';

// A text longer than one read of a line, so a get reads its line in steps.
const LONG = `first, with a long text: ${'x'.repeat(40_000)}`;

test('a MemoryCorpus gives its size, has, get and each document in the order of the map, and undefined for an id it lacks', async () => {
  // Arrange
  const corpus = new MemoryCorpus(
    new Map([
      ['d2', { title: 'Two', text: 'second' }],
      ['d1', { title: undefined, text: 'first' }],
    ]),
  );

  // Act
  const read = {
    size: corpus.size,
    has: [corpus.has('d1'), corpus.has('d9')],
    get: [await corpus.get('d2'), await corpus.get('d9')],
    documents: await Array.fromAsync(corpus),
  };

  // Assert
  assert.deepEqual(read, {
    size: 2,
    has: [true, false],
    get: [{ title: 'Two', text: 'second' }, undefined],
    documents: [
      ['d2', { title: 'Two', text: 'second' }],
      ['d1', { title: undefined, text: 'first' }],
    ],
  });
});

test('a MemoryCorpus copies its map, so a later change to the map does not change the corpus', async () => {
  // Arrange
  const documents = new Map([['d1', { title: undefined, text: 'first' }]]);
  const corpus = new MemoryCorpus(documents);

  // Act
  documents.set('d2', { title: undefined, text: 'second' });
  documents.delete('d1');

  // Assert
  assert.deepEqual(await Array.fromAsync(corpus), [
    ['d1', { title: undefined, text: 'first' }],
  ]);
});

test('the corpus of corpus.jsonl gives its size, has, get of a line by its id and each document in the order of the file, and undefined for an id it lacks', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('corpus-', {
    files: {
      'corpus.jsonl':
        '{"_id": "d3", "title": "Three", "text": "third"}\n' +
        `{"_id": 1, "text": "${LONG}"}\n` +
        '{"_id": "d2", "title": "Two", "text": "second"}\n',
      'queries.jsonl': '{"_id": "q1", "text": "one"}\n',
    },
  });
  const { corpus } = await new BeirLayout({ split: 'test' }).readTopics(
    new DirFileSystem(folder.path),
  );

  // Act
  const read = {
    size: corpus.size,
    has: [corpus.has('1'), corpus.has('d9')],
    get: await Promise.all(['d2', '1', 'd3', 'd9'].map((id) => corpus.get(id))),
    documents: (await Array.fromAsync(corpus)).map(([id]) => id),
  };

  // Assert
  assert.deepEqual(read, {
    size: 3,
    has: [true, false],
    get: [
      { title: 'Two', text: 'second' },
      { title: undefined, text: LONG },
      { title: 'Three', text: 'third' },
      undefined,
    ],
    documents: ['d3', '1', 'd2'],
  });
});

test('get of the corpus of a corpus.jsonl that changed after the read rejects with an Error that names the file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('changed-', {
    files: {
      'corpus.jsonl':
        '{"_id": "d1", "text": "first"}\n{"_id": "d2", "text": "second"}\n',
      'queries.jsonl': '{"_id": "q1", "text": "one"}\n',
    },
  });
  const { corpus } = await new BeirLayout({ split: 'test' }).readTopics(
    new DirFileSystem(folder.path),
  );
  await writeFile(
    join(folder.path, 'corpus.jsonl'),
    '{"_id": "d3", "text": "first"}\n{"_id": "d4", "text": "second"}\n',
  );

  // Act
  const get = corpus.get('d2');

  // Assert
  await assert.rejects(
    get,
    (error: unknown) =>
      Error.isError(error) &&
      error.constructor === Error &&
      /^corpus\.jsonl: line at byte 31: the file changed after the read and no longer holds the row of "d2" here$/.test(
        error.message,
      ),
  );
});

void test.each(
  [
    {
      name: 'for await over',
      use: ({ corpus }: TopicsData): Promise<unknown> =>
        Array.fromAsync(corpus),
      refusal: new RefusedDataError(
        'corpus.jsonl: line 1: _id is a non-empty string or a number, not ""',
      ),
    },
    {
      name: 'beirLayout.write of',
      use: async (topics: TopicsData): Promise<void> => {
        await using copy = await new TemporaryFiles().directory('copy-');
        await new BeirLayout({ split: 'test' }).write(
          new Topics({ ...topics, ignoreIdenticalIds: false }),
          copy.path,
        );
      },
      refusal: new RefusedDataError(
        'corpus.jsonl: line 1: _id is a non-empty string or a number, not ""',
      ),
    },
    {
      name: 'get of',
      use: ({ corpus }: TopicsData): Promise<unknown> => corpus.get('d1'),
      refusal: new Error(
        'corpus.jsonl: line at byte 0: the file changed after the read and no longer holds the row of "d1" here',
      ),
    },
  ],
  ({ name, use, refusal }) =>
    test(`${name} a corpus whose row got an empty id after the read rejects, and names the file`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('emptied-', {
        files: {
          'corpus.jsonl': '{"_id": "d1", "text": "first"}\n',
          'queries.jsonl': '{"_id": "q1", "text": "one"}\n',
        },
      });
      const topics = await new BeirLayout({ split: 'test' }).readTopics(
        new DirFileSystem(folder.path),
      );
      await writeFile(
        join(folder.path, 'corpus.jsonl'),
        '{"_id": "", "text": "first"}\n',
      );

      // Act
      const used = use(topics);

      // Assert
      await assert.rejects(used, refusal);
    }),
);
