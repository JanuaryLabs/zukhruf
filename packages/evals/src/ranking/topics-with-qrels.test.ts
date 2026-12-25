import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  MemoryCorpus,
  RefusedDataError,
  TopicsWithQrels,
  TrecQrels,
} from './index.ts';

test('new TopicsWithQrels holds every query of the topics, the qrels that judge only some of them, and its ignoreIdenticalIds', () => {
  // Arrange
  const qrels = new TrecQrels().parse('q1 0 a 1\n');

  // Act
  const topics = new TopicsWithQrels({
    corpus: new MemoryCorpus(new Map([['a', { title: undefined, text: 'a' }]])),
    queries: new Map([
      ['q1', 'one'],
      ['q2', 'two'],
    ]),
    qrels,
    ignoreIdenticalIds: true,
  });

  // Assert
  assert.deepEqual(
    {
      queries: [...topics.queries.keys()],
      judged: [...topics.qrels.queries],
      ignoreIdenticalIds: topics.ignoreIdenticalIds,
    },
    { queries: ['q1', 'q2'], judged: ['q1'], ignoreIdenticalIds: true },
  );
});

void test.each(
  [
    {
      name: 'a judged query that the topics lack',
      qrels: 'q1 0 a 1\nq9 0 a 1\n',
      message:
        'The qrels of the test collection judge the query "q9", which its queries lack',
    },
    {
      name: 'a judged document that the corpus lacks',
      qrels: 'q1 0 a 1\nq1 0 d9 0\n',
      message:
        'The qrels of the test collection judge the document "d9" for the query "q1", which its corpus lacks',
    },
  ],
  ({ name, qrels, message }) =>
    test(`new TopicsWithQrels refuses ${name} with a RefusedDataError that names it`, () => {
      assert.throws(
        () =>
          new TopicsWithQrels({
            corpus: new MemoryCorpus(
              new Map([['a', { title: undefined, text: 'a' }]]),
            ),
            queries: new Map([
              ['q1', 'one'],
              ['q2', 'two'],
            ]),
            qrels: new TrecQrels().parse(qrels),
            ignoreIdenticalIds: false,
          }),
        (error) =>
          error instanceof RefusedDataError && error.message === message,
      );
    }),
);
