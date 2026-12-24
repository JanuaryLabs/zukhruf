import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  DepthPool,
  JsonQrels,
  MemoryCorpus,
  Pool,
  Qrels,
  TestCollection,
  Topics,
  TopicsWithQrels,
  TrecQrels,
  TrecRun,
} from './index.ts';

const collection = (qrels: string, ignoreIdenticalIds: boolean) => {
  const judged = new TrecQrels().parse(qrels);
  return new TestCollection({
    corpus: new MemoryCorpus(
      new Map(
        ['a', 'b', 'c', 'd', 'q1', 'q2'].map((id) => [
          id,
          { title: undefined, text: id },
        ]),
      ),
    ),
    queries: new Map([...judged.queries].map((query) => [query, query])),
    qrels: judged,
    ignoreIdenticalIds,
  });
};

test("pool gives, for each query, the union of each run's first depth documents: a pair that the qrels grade keeps its grade, a pair that they do not grade -1, and a query that no run answers no entry", () => {
  const judged = collection('q1 0 a 2\nq1 0 b 0\nq2 0 c 1\nq3 0 d 1\n', false);
  const runs = [
    new TrecRun().parse(
      'q1 Q0 a 1 3 one\nq1 Q0 x 2 2 one\nq1 Q0 c 3 1 one\nq2 Q0 y 1 1 one\n',
      { name: 'one' },
    ),
    new TrecRun().parse(
      'q1 Q0 b 1 3 two\nq1 Q0 a 2 2 two\nq1 Q0 d 3 1 two\nq9 Q0 a 1 1 two\n',
      { name: 'two' },
    ),
  ];

  const pool = new DepthPool({ depth: 2 }).pool(judged, runs);

  assert.deepEqual(
    pool.qrels,
    new Map([
      [
        'q1',
        new Map([
          ['a', 2],
          ['x', -1],
          ['b', 0],
        ]),
      ],
      ['q2', new Map([['y', -1]])],
    ]),
  );
});

test('pool of topics with no judged qrels gives every pooled pair of each query of the topics -1, as trectools pools from the runs alone, and a query that no run answers no entry', () => {
  // Arrange
  const topics = new Topics({
    corpus: new MemoryCorpus(new Map([['a', { title: undefined, text: 'a' }]])),
    queries: new Map([
      ['q1', 'one'],
      ['q2', 'two'],
      ['q3', 'three'],
    ]),
    ignoreIdenticalIds: false,
  });
  const runs = [
    new TrecRun().parse('q1 Q0 a 1 2 one\nq1 Q0 b 2 1 one\nq2 Q0 c 1 1 one\n', {
      name: 'one',
    }),
    new TrecRun().parse('q2 Q0 a 1 1 two\nq9 Q0 a 1 1 two\n', { name: 'two' }),
  ];

  // Act
  const pool = new DepthPool({ depth: 2 }).pool(topics, runs);

  // Assert
  assert.deepEqual(
    pool.qrels,
    new Map([
      [
        'q1',
        new Map([
          ['a', -1],
          ['b', -1],
        ]),
      ],
      [
        'q2',
        new Map([
          ['c', -1],
          ['a', -1],
        ]),
      ],
    ]),
  );
});

test('pool keeps the human grades of a test collection, and gives the same corpus and queries as plain topics -1 for every pooled pair', () => {
  // Arrange
  const judged = collection('q1 0 a 2\nq1 0 b 0\n', false);
  const topics = new Topics({
    corpus: judged.corpus,
    queries: judged.queries,
    ignoreIdenticalIds: false,
  });
  const run = new TrecRun().parse('q1 Q0 a 1 2 one\nq1 Q0 b 2 1 one\n', {
    name: 'one',
  });
  const depthPool = new DepthPool({ depth: 2 });

  // Act
  const graded = depthPool.pool(judged, [run]);
  const ungraded = depthPool.pool(topics, [run]);

  // Assert
  assert.deepEqual(
    { graded: graded.qrels, ungraded: ungraded.qrels },
    {
      graded: new Map([
        [
          'q1',
          new Map([
            ['a', 2],
            ['b', 0],
          ]),
        ],
      ]),
      ungraded: new Map([
        [
          'q1',
          new Map([
            ['a', -1],
            ['b', -1],
          ]),
        ],
      ]),
    },
  );
});

test('pool of topics with qrels keeps the grades of the queries that their qrels judge and gives -1 to every other pooled pair, of a judged query or of a query that no qrels judge, as TREC pools again with the judgments of earlier rounds', () => {
  // Arrange
  const topics = new TopicsWithQrels({
    corpus: new MemoryCorpus(
      new Map(
        ['a', 'b', 'c'].map((id) => [id, { title: undefined, text: id }]),
      ),
    ),
    queries: new Map([
      ['q1', 'one'],
      ['q2', 'two'],
      ['q3', 'three'],
    ]),
    qrels: new TrecQrels().parse('q1 0 a 2\nq1 0 b 0\n'),
    ignoreIdenticalIds: false,
  });
  const runs = [
    new TrecRun().parse('q1 Q0 a 1 2 one\nq1 Q0 x 2 1 one\nq2 Q0 a 1 1 one\n', {
      name: 'one',
    }),
    new TrecRun().parse('q1 Q0 b 1 1 two\nq2 Q0 c 1 1 two\n', { name: 'two' }),
  ];

  // Act
  const pool = new DepthPool({ depth: 2 }).pool(topics, runs);

  // Assert
  assert.deepEqual(
    pool.qrels,
    new Map([
      [
        'q1',
        new Map([
          ['a', 2],
          ['x', -1],
          ['b', 0],
        ]),
      ],
      [
        'q2',
        new Map([
          ['a', -1],
          ['c', -1],
        ]),
      ],
    ]),
  );
});

test('pool of a test collection writes the same qrels file, byte for byte, as topics with qrels of its corpus, queries and qrels', () => {
  // Arrange
  const judged = collection('q1 0 a 2\nq1 0 b 0\nq2 0 c 1\n', false);
  const topics = new TopicsWithQrels(judged);
  const runs = [
    new TrecRun().parse('q1 Q0 a 1 3 one\nq1 Q0 x 2 2 one\nq2 Q0 y 1 1 one\n', {
      name: 'one',
    }),
    new TrecRun().parse('q1 Q0 b 1 3 two\nq2 Q0 c 1 1 two\n', { name: 'two' }),
  ];
  const depthPool = new DepthPool({ depth: 2 });

  // Act
  const [ofCollection, ofTopics] = [judged, topics].map((part) =>
    new JsonQrels().stringify(new Qrels(depthPool.pool(part, runs).qrels)),
  );

  // Assert
  assert.deepEqual(
    { ofCollection, ofTopics },
    {
      ofCollection:
        '{\n  "q1": {\n    "a": 2,\n    "x": -1,\n    "b": 0\n  },\n  "q2": {\n    "y": -1,\n    "c": 1\n  }\n}\n',
      ofTopics:
        '{\n  "q1": {\n    "a": 2,\n    "x": -1,\n    "b": 0\n  },\n  "q2": {\n    "y": -1,\n    "c": 1\n  }\n}\n',
    },
  );
});

void test.each(
  [
    {
      flag: true,
      effect:
        "drops the query's own document before the depth cut, so the next document is pooled and no self-pair is",
      pooled: [
        ['a', 1],
        ['b', -1],
      ],
    },
    {
      flag: false,
      effect: "pools the query's own document",
      pooled: [
        ['q1', -1],
        ['a', 1],
      ],
    },
  ] as const,
  ({ flag, effect, pooled }) =>
    test(`pool on a collection with ignoreIdenticalIds ${String(flag)} ${effect}`, () => {
      const judged = collection('q1 0 a 1\n', flag);

      const pool = new DepthPool({ depth: 2 }).pool(judged, [
        new TrecRun().parse(
          'q1 Q0 q1 1 3 one\nq1 Q0 a 2 2 one\nq1 Q0 b 3 1 one\n',
          { name: 'one' },
        ),
      ]);

      assert.deepEqual(pool.qrels, new Map([['q1', new Map(pooled)]]));
    }),
);

test('pool refuses runs that repeat a name with a TypeError', () => {
  const judged = collection('q1 0 a 1\n', false);
  const run = () => new TrecRun().parse('q1 Q0 a 1 1 same\n', { name: 'same' });

  assert.throws(
    () => new DepthPool({ depth: 1 }).pool(judged, [run(), run()]),
    (error) =>
      error instanceof TypeError &&
      /Each run of a pool has its own name, but "same" repeats/.test(
        error.message,
      ),
  );
});

void test.each([0, 1.5, -1], (depth) =>
  test(`new DepthPool refuses the depth ${depth} with a RangeError`, () => {
    assert.throws(
      () => new DepthPool({ depth }),
      (error) =>
        error instanceof RangeError &&
        error.message ===
          `The depth of a pool is a whole number of 1 or more, not ${depth}`,
    );
  }),
);

test('a pool counts its pairs, its pairs to grade (a grade below 0) and its judged pairs (0 or more)', () => {
  const pool = new Pool(
    new Map([
      [
        'q1',
        new Map([
          ['a', 2],
          ['b', -1],
          ['c', 0],
        ]),
      ],
      [
        'q2',
        new Map([
          ['d', -2],
          ['e', 1],
        ]),
      ],
    ]),
  );

  assert.deepEqual(
    { pairs: pool.pairs, toGrade: pool.toGrade, judged: pool.judged },
    { pairs: 5, toGrade: 2, judged: 3 },
  );
});

void test.each(
  [
    {
      which: 'to-grade',
      pairs: [
        { query: 'q1', document: 'b' },
        { query: 'q2', document: 'd' },
      ],
    },
    {
      which: 'graded',
      pairs: [
        { query: 'q1', document: 'a' },
        { query: 'q1', document: 'c' },
        { query: 'q2', document: 'e' },
      ],
    },
    {
      which: [
        { query: 'q2', document: 'e' },
        { query: 'q1', document: 'b' },
      ],
      pairs: [
        { query: 'q2', document: 'e' },
        { query: 'q1', document: 'b' },
      ],
    },
  ] as const,
  ({ which, pairs }) =>
    test(`pool.select(${JSON.stringify(which)}) gives its pairs in the order of the pool, or the list as given`, () => {
      const pool = new Pool(
        new Map([
          [
            'q1',
            new Map([
              ['a', 2],
              ['b', -1],
              ['c', 0],
            ]),
          ],
          [
            'q2',
            new Map([
              ['d', -2],
              ['e', 1],
            ]),
          ],
        ]),
      );

      assert.deepEqual(pool.select(which), pairs);
    }),
);

test('pool.select refuses a listed pair that is not in the pool with a TypeError', () => {
  const pool = new Pool(new Map([['q1', new Map([['a', -1]])]]));

  assert.throws(
    () => pool.select([{ query: 'q1', document: 'z' }]),
    (error) =>
      error instanceof TypeError &&
      error.message ===
        'The listed pair of query q1 and document z is not in the pool',
  );
});
