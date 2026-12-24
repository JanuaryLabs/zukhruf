import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import { SqliteKeywordIndex, SqlitePassageStore } from '../sqlite.ts';
import { writeKeywordContract } from '../testing/keyword-contract.ts';

// The 4 passages of the review of #7499. N = 4, avgdl = 25 / 4 = 6.25.
const passages = [
  { id: 'p1', text: 'cache eviction policy notes for the server pool here' },
  { id: 'p2', text: 'memory cache memory' },
  { id: 'p3', text: 'memory pressure' },
  {
    id: 'p4',
    text: 'notes about the memory of the long running server process today',
  },
];

/** The contract of the passages, with a keyword index over it. */
function indexed(database: DatabaseSync): DatabaseSync {
  writeKeywordContract(database, passages);
  new SqliteKeywordIndex({
    store: new SqlitePassageStore({
      database,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_passages_fts',
  });
  return database;
}

/** The score that retrieval_bm25 gives each passage that the match finds. */
function scores(
  database: DatabaseSync,
  match: string,
  { k1, b, scored }: { k1: number; b: number; scored: number },
): Record<string, number> {
  return Object.fromEntries(
    database
      .prepare(
        `SELECT p.id, retrieval_bm25(docs_passages_fts, ?, ?, ?) AS score FROM docs_passages_fts JOIN docs_passages p ON p.rowid = docs_passages_fts.rowid WHERE docs_passages_fts MATCH ?`,
      )
      .all(k1, b, scored, match)
      .map(({ id, score }) => [String(id), Number(score)]),
  );
}

// Lucene's BM25Similarity, by hand: the score of a passage adds, for each
// term it holds, idf * f / (f + k1 * (1 - b + b * D / avgdl)), with
// idf = ln(1 + (N - n + 0.5) / (n + 0.5)). memory is in 3 passages, so its
// idf is ln(1 + 1.5 / 3.5) = 0.3566749439387324; cache is in 2, so its idf is
// ln(1 + 2.5 / 2.5) = 0.6931471805599453. D is 9, 3, 2 and 11 tokens.
void test.each(
  [
    [
      1.2,
      0.75,
      {
        p1: 0.26700584767332253,
        p2: 0.66130948722808358,
        p3: 0.22460638787073828,
        p4: 0.12367369762091969,
      },
    ],
    [
      0.9,
      0.4,
      {
        p1: 0.33674076008547671,
        p2: 0.66764363467140364,
        p3: 0.21548752050430908,
        p4: 0.16409410376275874,
      },
    ],
    [
      1.2,
      0,
      {
        p1: 0.31506690025452055,
        p2: 0.53798874021622822,
        p3: 0.16212497451760563,
        p4: 0.16212497451760563,
      },
    ],
    [
      1.2,
      1,
      {
        p1: 0.25408620988267794,
        p2: 0.7167357411880122,
        p3: 0.25771310978232109,
        p4: 0.11461277118853869,
      },
    ],
  ] as const,
  ([k1, b, expected]) =>
    test(`at k1 ${k1} and b ${b}, retrieval_bm25 gives each passage its score by Lucene's formula`, () => {
      // Arrange
      using database = indexed(open(':memory:', { allowExtension: true }));

      // Act
      const actual = scores(database, '"memory" OR "cache"', {
        k1,
        b,
        scored: 2,
      });

      // Assert
      assert.deepEqual(Object.keys(actual).toSorted(), [
        'p1',
        'p2',
        'p3',
        'p4',
      ]);
      for (const [id, score] of Object.entries(expected))
        assert.ok(
          Math.abs((actual[id] ?? Number.NaN) - score) <= 1e-12,
          `${id}: ${String(actual[id])} against ${score}`,
        );
    }),
);

test('a term in half of the passages or more adds a positive score, where FTS5 bm25() gives it about 0', () => {
  // Arrange
  using database = indexed(open(':memory:', { allowExtension: true }));

  // Act
  const actual = scores(database, '"memory"', { k1: 1.2, b: 0.75, scored: 1 });

  // Assert: memory is in 3 of 4 passages; bm25() gives p2 1.7e-6.
  assert.ok((actual['p2'] ?? 0) > 0.1, `p2: ${String(actual['p2'])}`);
});

test('at k1 0, a passage scores the idf of each phrase it holds, whatever its count and length', () => {
  // Arrange
  using database = indexed(open(':memory:', { allowExtension: true }));

  // Act
  const actual = scores(database, '"memory" OR "cache"', {
    k1: 0,
    b: 0.75,
    scored: 2,
  });

  // Assert: f / (f + 0) is 1 for a phrase the passage holds; p1 does not
  // hold memory, and that phrase adds 0, not 0 / 0.
  assert.deepEqual(actual, {
    p1: 0.6931471805599453,
    p2: 0.6931471805599453 + 0.3566749439387324,
    p3: 0.3566749439387324,
    p4: 0.3566749439387324,
  });
});

test('only the first scored phrases of the match add to the score; the phrases after them only find passages', () => {
  // Arrange
  using database = indexed(open(':memory:', { allowExtension: true }));

  // Act
  const actual = scores(database, '"memory" OR "cache"', {
    k1: 1.2,
    b: 0.75,
    scored: 1,
  });

  // Assert: p1 holds only cache, the second phrase, so it is found and scores
  // 0; p2 scores memory alone, 0.3566749439387324 * 2 / (2 + 1.2 * 0.61).
  assert.equal(actual['p1'], 0);
  assert.ok(
    Math.abs((actual['p2'] ?? Number.NaN) - 0.2611090365583692) <= 1e-12,
    `p2: ${String(actual['p2'])}`,
  );
});

test('a keyword index made after the host closes its connection and opens it again loads retrieval_bm25 into the new connection', () => {
  // Arrange: the open connection is a new SQLite connection on the same
  // DatabaseSync, without the function that the first index loaded, and in
  // memory it starts empty.
  using database = indexed(open(':memory:', { allowExtension: true }));
  database.close();
  database.open();

  // Act
  indexed(database);

  // Assert
  const actual = scores(database, '"memory" OR "cache"', {
    k1: 1.2,
    b: 0.75,
    scored: 2,
  });
  assert.deepEqual(Object.keys(actual).toSorted(), ['p1', 'p2', 'p3', 'p4']);
  for (const [id, score] of Object.entries({
    p1: 0.26700584767332253,
    p2: 0.66130948722808358,
    p3: 0.22460638787073828,
    p4: 0.12367369762091969,
  }))
    assert.ok(
      Math.abs((actual[id] ?? Number.NaN) - score) <= 1e-12,
      `${id}: ${String(actual[id])} against ${score}`,
    );
});

test('a keyword index over a connection that does not allow extensions is a TypeError that names allowExtension', () => {
  // Arrange
  using database = open(':memory:');
  writeKeywordContract(database, passages);
  const store = new SqlitePassageStore({
    database,
    passages: 'docs_passages',
    metadata: (columns) => columns,
  });

  // Act and assert
  assert.throws(
    () => new SqliteKeywordIndex({ store, table: 'docs_passages_fts' }),
    (error: unknown) =>
      error instanceof TypeError &&
      error.message.includes('allowExtension: true') &&
      Error.isError(error.cause) &&
      'code' in error.cause &&
      error.cause.code === 'ERR_INVALID_STATE',
  );
});

test('a keyword index over a closed connection rethrows the error of node:sqlite that the database is not open, not the TypeError about allowExtension', () => {
  // Arrange
  using database = open(':memory:', { allowExtension: true });
  writeKeywordContract(database, passages);
  const store = new SqlitePassageStore({
    database,
    passages: 'docs_passages',
    metadata: (columns) => columns,
  });
  database.close();

  // Act and assert
  assert.throws(
    () => new SqliteKeywordIndex({ store, table: 'docs_passages_fts' }),
    {
      name: 'Error',
      code: 'ERR_INVALID_STATE',
      message: 'database is not open',
    },
  );
});

void test.each([-1, Number.POSITIVE_INFINITY, Number.NaN, '2'], (weight) =>
  test(`a column weight of ${JSON.stringify(weight)}, not a finite number of 0 or more, is an SQLite error of retrieval_bm25 that names its column`, () => {
    // Arrange: node:sqlite binds NaN as NULL.
    using database = indexed(open(':memory:', { allowExtension: true }));

    // Act
    const run = () =>
      database
        .prepare(
          `SELECT retrieval_bm25(docs_passages_fts, 1.2, 0.75, 1, ?) FROM docs_passages_fts WHERE docs_passages_fts MATCH '"memory"'`,
        )
        .all(weight);

    // Assert
    assert.throws(run, {
      code: 'ERR_SQLITE_ERROR',
      message:
        'retrieval_bm25 takes the weight of column 1 as a finite number of 0 or more',
    });
  }),
);
