import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { MemoryCorpus, RefusedDataError, Topics } from './index.ts';

test('new Topics holds the corpus that it gets, with no copy, every query with no grade and its ignoreIdenticalIds as given', () => {
  // Arrange
  const corpus = new MemoryCorpus(
    new Map([['d1', { title: undefined, text: 'x' }]]),
  );
  const queries = new Map([
    ['q1', 'one'],
    ['q2', 'two'],
  ]);

  // Act
  const topics = new Topics({ corpus, queries, ignoreIdenticalIds: true });

  // Assert
  assert.equal(topics.corpus, corpus);
  assert.deepEqual(
    {
      queries: topics.queries,
      ignoreIdenticalIds: topics.ignoreIdenticalIds,
    },
    { queries, ignoreIdenticalIds: true },
  );
});

test('new Topics refuses an empty list of queries with a RefusedDataError', () => {
  // Act
  const build = () =>
    new Topics({
      corpus: new MemoryCorpus(
        new Map([['d1', { title: undefined, text: 'x' }]]),
      ),
      queries: new Map(),
      ignoreIdenticalIds: false,
    });

  // Assert
  assert.throws(
    build,
    (error: unknown) =>
      error instanceof RefusedDataError &&
      error.message === 'A test collection holds one query or more, not none',
  );
});

test('new Topics refuses an empty corpus with a RefusedDataError', () => {
  // Act
  const build = () =>
    new Topics({
      corpus: new MemoryCorpus(new Map()),
      queries: new Map([['q1', 'one']]),
      ignoreIdenticalIds: false,
    });

  // Assert
  assert.throws(
    build,
    (error: unknown) =>
      error instanceof RefusedDataError &&
      error.message ===
        'The corpus of a test collection holds one document or more, not none',
  );
});
