import assert from 'node:assert/strict';
import { type DatabaseSync, constants } from 'node:sqlite';

import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import {
  FieldCollapse,
  type GroupScore,
  InnerHits,
  type Metadata,
  type ScoreScale,
  SumScore,
} from '../index.ts';
import {
  AndMatch,
  CommonTermsMatch,
  OrMatch,
  SqliteBM25Retriever,
  SqliteKeywordIndex,
  type SqliteMatch,
  SqlitePassageStore,
} from '../sqlite.ts';
import { ids } from '../testing/ids.ts';
import {
  type KeywordPassage,
  keywordContractSchema,
  writeKeywordContract,
} from '../testing/keyword-contract.ts';
import { RecordingMetadata } from '../testing/recording-metadata.ts';

function contract(passages: readonly KeywordPassage[]): DatabaseSync {
  const database = open(':memory:', { allowExtension: true });
  writeKeywordContract(database, passages);
  return database;
}

/**
 * Lucene's BM25Similarity, by hand: each word of `query` adds, to each
 * passage that holds it, idf * f / (f + k1 * (1 - b + b * D / avgdl)), with
 * idf = ln(1 + (N - n + 0.5) / (n + 0.5)). N is the passages, n the passages
 * that hold the word, f its count in the passage, D the words of the
 * passage and avgdl the words of all passages divided by N. A word is a
 * white-space word in lower case, as unicode61 splits the texts of these
 * tests. A repeated word of the query adds once for each repeat.
 */
function lucene(
  passages: readonly KeywordPassage[],
  query: string,
  { k1, b }: { readonly k1: number; readonly b: number } = { k1: 1.2, b: 0.75 },
): Map<string, number> {
  const words = passages.map(({ id, text }) => ({
    id,
    words: text.toLowerCase().split(/\s+/),
  }));
  const avgdl =
    words.reduce((sum, passage) => sum + passage.words.length, 0) /
    passages.length;
  const scores = new Map<string, number>();
  for (const term of query.toLowerCase().split(/\s+/)) {
    const n = words.filter((passage) => passage.words.includes(term)).length;
    const idf = Math.log(1 + (passages.length - n + 0.5) / (n + 0.5));
    for (const passage of words) {
      const f = passage.words.filter((word) => word === term).length;
      if (f === 0) continue;
      const D = passage.words.length;
      scores.set(
        passage.id,
        (scores.get(passage.id) ?? 0) +
          (idf * f) / (f + k1 * (1 - b + (b * D) / avgdl)),
      );
    }
  }
  return scores;
}

/** Each score within 1e-12 of the one expected, as a JavaScript sum and the C sum can differ in the last bits. */
function assertScores(
  actual: readonly (readonly [string, number | undefined])[],
  expected: readonly (readonly [string, number])[],
): void {
  assert.deepEqual(
    actual.map(([id]) => id),
    expected.map(([id]) => id),
  );
  for (const [i, [id, score]] of actual.entries()) {
    const want = expected[i]?.[1] ?? Number.NaN;
    assert.ok(
      Math.abs((score ?? Number.NaN) - want) <= 1e-12,
      `${id}: ${String(score)} against ${want}`,
    );
  }
}

test('the passages come best first with BM25 as Lucene scores it, so a better match has a higher score, and a tie goes to the smaller id', async () => {
  // Arrange
  const corpus = [
    { id: 'c', text: 'signing certificates expire' },
    { id: 'k2', text: 'rotate the signing key' },
    { id: 'b', text: 'rotate key key key' },
    { id: 'k1', text: 'rotate the signing key' },
    { id: 'd', text: 'nothing here at all' },
  ];
  using database = contract(corpus);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const results = (await retriever.retrieve('rotate key')).passages;

  // Assert
  assert.deepEqual(ids(results), ['b', 'k1', 'k2']);
  assertScores(
    results.map(({ passage, score }) => [passage.id, score]),
    [...lucene(corpus, 'rotate key')].toSorted(
      ([a, x], [b, y]) => y - x || a.localeCompare(b),
    ),
  );
  assert.ok(results.every(({ score }) => score > 0));
  assert.ok((results[0]?.score ?? 0) > (results[1]?.score ?? 0));
  assert.deepEqual(results[1]?.passage, {
    id: 'k1',
    text: 'rotate the signing key',
    source: 'doc-k1',
    seq: 0,
    start: 0,
    end: 22,
    metadata: { product: null },
  });
});

test('passages that are a view with an integer rowid column are searched through that rowid, and the rowid is not metadata', async () => {
  // Arrange: the rowid of the keywords is in another order than their ids.
  using database = open(':memory:', { allowExtension: true });
  database.exec(`
    ${keywordContractSchema}
    INSERT INTO docs_parts VALUES ('doc-a', 0, 0, 13, 'compile C code', 'gcc'), ('doc-b', 0, 0, 21, 'fix a broken git repo', 'git');
    INSERT INTO docs_keywords VALUES (70, 'a', 'doc-a', 0, 'compile C code'), (30, 'b', 'doc-b', 0, 'fix a broken git repo');
  `);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const git = (await retriever.retrieve('git')).passages;
  const compile = (await retriever.retrieve('compile')).passages;

  // Assert
  assert.deepEqual(
    git.map(({ passage }) => passage),
    [
      {
        id: 'b',
        text: 'fix a broken git repo',
        source: 'doc-b',
        seq: 0,
        start: 0,
        end: 21,
        metadata: { product: 'git' },
      },
    ],
  );
  assert.deepEqual(ids(compile), ['a']);
});

test('the words of the query join with OR under CommonTermsMatch with a cutoffFrequency of 20,000, where no word is in more than 20,000 passages, and under OrMatch, and with AND under AndMatch', async () => {
  // Arrange
  using database = contract([
    { id: 'both', text: 'rotate the signing key' },
    { id: 'rotate', text: 'rotate logs daily' },
    { id: 'signing', text: 'signing certificates' },
    { id: 'neither', text: 'nothing here' },
  ]);
  const index = new SqliteKeywordIndex({
    store: new SqlitePassageStore({
      database,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_passages_fts',
  });

  // Act
  const byDefault = (
    await new SqliteBM25Retriever({
      matching: new CommonTermsMatch(index, { cutoffFrequency: 20_000 }),
    }).retrieve('rotate signing')
  ).passages;
  const and = (
    await new SqliteBM25Retriever({ matching: new AndMatch(index) }).retrieve(
      'rotate signing',
    )
  ).passages;
  const or = (
    await new SqliteBM25Retriever({ matching: new OrMatch(index) }).retrieve(
      'rotate signing',
    )
  ).passages;

  // Assert
  assert.deepEqual(ids(and), ['both']);
  assert.deepEqual(ids(or).toSorted(), ['both', 'rotate', 'signing']);
  assert.equal(ids(or)[0], 'both');
  assert.deepEqual(byDefault, or);
});

test('keywords are matched in place of the words of query, and the words of query when the bundle has no keywords, as when the query is a string', async () => {
  // Arrange
  using database = contract([
    { id: 'both', text: 'rotate the signing key' },
    { id: 'renew', text: 'renew the certificate' },
  ]);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const byKeywords = (
    await retriever.retrieve({
      query: 'renew certificate',
      keywords: ['rotate', 'signing key'],
    })
  ).passages;
  const byQuery = (await retriever.retrieve({ query: 'renew certificate' }))
    .passages;
  const byString = (await retriever.retrieve('renew certificate')).passages;

  // Assert: 'signing key' is one phrase, which 'both' holds.
  assert.deepEqual(ids(byKeywords), ['both']);
  assert.deepEqual(ids(byQuery), ['renew']);
  assert.deepEqual(byString, byQuery);
});

test('each keyword is one phrase, so its words match side by side and in order, under AND and under OR, while each word of a text matches anywhere', async () => {
  // Arrange: 'reversed' and 'apart' hold every word of the keywords, but
  // not side by side in their order.
  using database = contract([
    { id: 'hf', text: 'chronic heart failure in adults' },
    { id: 'reversed', text: 'failure of the heart muscle' },
    { id: 'ace', text: 'an ACE inhibitor lowers pressure' },
    { id: 'both', text: 'heart failure treated with an ACE inhibitor' },
    { id: 'apart', text: 'failure of the heart and an inhibitor of ACE' },
  ]);
  const index = new SqliteKeywordIndex({
    store: new SqlitePassageStore({
      database,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_passages_fts',
  });
  const and = new SqliteBM25Retriever({ matching: new AndMatch(index) });
  const or = new SqliteBM25Retriever({ matching: new OrMatch(index) });
  const keywords = ['heart failure', 'ACE inhibitor'] as const;

  // Act
  const results = {
    one: ids(
      (await and.retrieve({ query: 'hf', keywords: ['heart failure'] }))
        .passages,
    ),
    and: ids((await and.retrieve({ query: 'hf', keywords })).passages),
    or: ids((await or.retrieve({ query: 'hf', keywords })).passages),
    text: ids((await and.retrieve('heart failure')).passages),
  };

  // Assert
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(results).map(([name, found]) => [name, found.toSorted()]),
    ),
    {
      one: ['both', 'hf'],
      and: ['both'],
      or: ['ace', 'both', 'hf'],
      text: ['apart', 'both', 'hf', 'reversed'],
    },
  );
});

test('a keyword with FTS5 syntax in it is one phrase of text: its OR, quotes and hyphen are part of the phrase and never run as operators', async () => {
  // Arrange
  using database = contract([
    { id: 'or', text: 'heart or failure' },
    { id: 'reversed', text: 'failure or heart' },
    { id: 'hf', text: 'heart failure' },
  ]);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });
  const byKeyword = async (keyword: string) =>
    ids(
      (await retriever.retrieve({ query: 'q', keywords: [keyword] })).passages,
    );

  // Act
  const results = {
    // As FTS5, OR would join heart and failure and match every passage.
    or: await byKeyword('heart OR failure'),
    // Not doubled, the quotes would end the phrase and run OR.
    quotes: await byKeyword('heart" OR "failure'),
    // Unquoted, `-` opens a column filter: "no such column: failure".
    hyphen: await byKeyword('heart-failure'),
  };

  // Assert
  assert.deepEqual(results, {
    or: ['or'],
    quotes: ['or'],
    hyphen: ['hf'],
  });
});

test('each word of the query is a phrase, so FTS5 syntax in it matches as text and never runs as an operator', async () => {
  // Arrange
  using database = contract([
    { id: 'hyphen', text: 'the key-rotation runbook' },
    { id: 'column', text: 'text: see the title' },
    { id: 'quote', text: 'she said hi' },
    { id: 'near', text: 'stay near key points' },
    { id: 'or', text: 'this or that' },
  ]);
  // Under AND, a word that runs as an operator would change what matches.
  const retriever = new SqliteBM25Retriever({
    matching: new AndMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
    ),
  });

  // Act
  const results = {
    // Unquoted, `-` opens a column filter: "no such column: rotation".
    hyphen: ids((await retriever.retrieve('key-rotation')).passages),
    // Unquoted, `text:` filters the column text.
    column: ids((await retriever.retrieve('text: title')).passages),
    // A `"` in a word is doubled, so it cannot end the phrase.
    quote: ids((await retriever.retrieve('said "hi"')).passages),
    near: ids((await retriever.retrieve('NEAR(key points)')).passages),
    // Unquoted, OR would join "this" and "nothing" and match.
    or: ids((await retriever.retrieve('this OR nothing')).passages),
    orAlone: ids((await retriever.retrieve('or')).passages),
    star: ids((await retriever.retrieve('*')).passages),
    // Not doubled, the quotes would close the phrase and run OR: "nothing"OR"key".
    closingQuote: ids((await retriever.retrieve('nothing"OR"key')).passages),
  };

  // Assert
  assert.deepEqual(results, {
    hyphen: ['hyphen'],
    column: ['column'],
    quote: ['quote'],
    near: ['near'],
    or: [],
    orAlone: ['or'],
    star: [],
    closingQuote: [],
  });
});

test('a query of no words gives no passages', async () => {
  // Arrange
  using database = contract([{ id: 'a', text: 'rotate the key' }]);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const results = (await retriever.retrieve(' \t\n ')).passages;

  // Assert
  assert.deepEqual(results, []);
});

test('keywords of no words reject with a RangeError that names keywords, since a blank keyword is a caller bug and not an empty search', async () => {
  // Arrange
  using database = contract([{ id: 'a', text: 'rotate the key' }]);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const result = retriever.retrieve({
    query: 'rotate the key',
    keywords: ['  '],
  });

  // Assert
  await assert.rejects(result, {
    name: 'RangeError',
    message: 'The keywords of a query bundle hold no word: got ["  "]',
  });
});

void test.each(
  [
    [
      { entrez: 'term' },
      'The query of a query bundle is not a string: got undefined',
    ],
    [
      { query: 'rotate the key', keywords: ['rotate', 7] },
      'The keywords of a query bundle are not a list of strings: got ["rotate",7]',
    ],
    [
      { query: 'rotate the key', keywords: 'rotate' },
      'The keywords of a query bundle are not a list of strings: got "rotate"',
    ],
  ] as const,
  ([bundle, message]) =>
    test(`${JSON.stringify(bundle)}, from a caller with no types, rejects with a RangeError, since a keyword search matches text only`, async () => {
      // Arrange
      using database = contract([{ id: 'a', text: 'rotate the key' }]);
      const retriever = new SqliteBM25Retriever({
        matching: new CommonTermsMatch(
          new SqliteKeywordIndex({
            store: new SqlitePassageStore({
              database,
              passages: 'docs_passages',
              metadata: (columns) => columns,
            }),
            table: 'docs_passages_fts',
          }),
          { cutoffFrequency: 20_000 },
        ),
      });

      // Act
      // @ts-expect-error: a caller with no types passes a bundle with no string query
      const result = retriever.retrieve(bundle);

      // Assert
      await assert.rejects(result, { name: 'RangeError', message });
    }),
);

test('a keyword search gives 10 passages when the call gives no topK, topK when it gives one, and only the passages its filter selects', async () => {
  // Arrange
  using database = contract(
    Array.from({ length: 12 }, (_, i) => ({
      id: `p${String(i).padStart(2, '0')}`,
      text: 'rotate the key',
      product: i % 2 === 0 ? 'vault' : 'consul',
    })),
  );
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const byDefault = (await retriever.retrieve('key')).passages;
  const two = (await retriever.retrieve('key', { topK: 2 })).passages;
  const filtered = (
    await retriever.retrieve('key', {
      filter: {
        operator: 'AND',
        conditions: [
          { field: 'metadata.product', operator: '==', value: 'consul' },
          { field: 'source', operator: 'not in', value: ['doc-p01'] },
        ],
      },
    })
  ).passages;

  // Assert
  assert.deepEqual(
    ids(byDefault),
    Array.from({ length: 10 }, (_, i) => `p${String(i).padStart(2, '0')}`),
  );
  assert.deepEqual(ids(two), ['p00', 'p01']);
  assert.deepEqual(ids(filtered), ['p03', 'p05', 'p07', 'p09', 'p11']);
});

test('an aborted keyword search rejects with the reason of its signal', async () => {
  // Arrange
  using database = contract([{ id: 'a', text: 'rotate the key' }]);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });
  const reason = new Error('cancelled');

  // Act
  const result = retriever.retrieve('key', {
    signal: AbortSignal.abort(reason),
  });

  // Assert
  await assert.rejects(result, (error) => error === reason);
});

test('a passages relation and an index whose names need quoting are searched by those names', async () => {
  // Arrange
  using database = open(':memory:', { allowExtension: true });
  database.exec(`
    CREATE TABLE "docs ""keywords""" (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, source TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL, text TEXT NOT NULL) STRICT;
    CREATE VIRTUAL TABLE "docs ""fts""" USING fts5(text, content = 'docs "keywords"');
    CREATE TRIGGER "docs ""keywords"" ai" AFTER INSERT ON "docs ""keywords""" BEGIN INSERT INTO "docs ""fts""" (rowid, text) VALUES (new.rowid, new.text); END;
    CREATE VIEW "docs ""passages""" AS SELECT rowid AS rowid, id, source, seq, start, "end", text FROM "docs ""keywords""";
    INSERT INTO "docs ""keywords""" (id, source, seq, start, "end", text) VALUES ('a', 's', 0, 0, 14, 'rotate the key');
  `);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs "passages"',
          metadata: (columns) => columns,
        }),
        table: 'docs "fts"',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const results = (await retriever.retrieve('key')).passages;

  // Assert
  assert.deepEqual(ids(results), ['a']);
});

test('the metadata of each passage is what the metadata of its store reads from the other columns of its row, through retrieve and a filter on it', async () => {
  // Arrange
  using database = contract([
    { id: 'k', text: 'rotate the key', product: 'kms' },
    { id: 'v', text: 'rotate the vault key', product: 'vault' },
  ]);
  const metadata = new RecordingMetadata(({ product }) => {
    if (product !== 'kms' && product !== 'vault') {
      throw new TypeError(
        `A passage is of kms or vault, not ${String(product)}`,
      );
    }
    return { product };
  });
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: metadata.read,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const all = (await retriever.retrieve('rotate key')).passages;
  const vault = (
    await retriever.retrieve('rotate key', {
      filter: { field: 'metadata.product', operator: '==', value: 'vault' },
    })
  ).passages;

  // Assert
  const passages = [...all, ...vault].map(({ passage }) => passage);
  assert.deepEqual(
    passages.map(({ id, metadata }) => [id, metadata]),
    [
      ['k', { product: 'kms' }],
      ['v', { product: 'vault' }],
      ['v', { product: 'vault' }],
    ],
  );
  assert.ok(passages.every((passage) => metadata.gave(passage.metadata)));
  // The rowid that the index joins on is no metadata column (ADR 0004).
  assert.deepEqual(metadata.columns[0], { product: 'kms' });
});

// A keyword retriever over the contract's index, with the match given.
const keywordsOf = (
  database: DatabaseSync,
  match: (index: SqliteKeywordIndex) => SqliteMatch<Metadata>,
) =>
  new SqliteBM25Retriever({
    matching: match(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
    ),
  });

test('a question with a word that no passage holds still finds the passages of its other words, under a cutoffFrequency of 20,000 and when its other words are all common', async () => {
  // Arrange
  using database = contract([
    { id: 'r1', text: 'rotate the key' },
    { id: 'r2', text: 'rotate logs' },
    { id: 'k', text: 'signing key' },
  ]);

  // Act
  const byDefault = (
    await keywordsOf(
      database,
      (index) => new CommonTermsMatch(index, { cutoffFrequency: 20_000 }),
    ).retrieve('rotate zzyzx')
  ).passages;
  // 'rotate' is in 2 passages, so with a cutoff of 1 it is common.
  const common = (
    await keywordsOf(
      database,
      (index) => new CommonTermsMatch(index, { cutoffFrequency: 1 }),
    ).retrieve('rotate zzyzx')
  ).passages;

  // Assert
  assert.deepEqual(ids(byDefault).toSorted(), ['r1', 'r2']);
  assert.deepEqual(ids(common).toSorted(), ['r1', 'r2']);
});

test('with a count cutoffFrequency, a passage that holds only words in more passages than the cutoff is not returned while a passage with a rarer word is, and a common word raises the score of the passage that holds it', async () => {
  // Arrange: 'dose' is in 4 passages, 'apixaban' in 2; r1 and r2 have the
  // same length, so only 'dose' can tell their scores apart.
  using database = contract([
    { id: 'r1', text: 'apixaban dose' },
    { id: 'r2', text: 'apixaban twice' },
    { id: 'c1', text: 'dose adjusted' },
    { id: 'c2', text: 'dose missed' },
    { id: 'c3', text: 'dose timing' },
  ]);

  // Act
  const results = (
    await keywordsOf(
      database,
      (index) => new CommonTermsMatch(index, { cutoffFrequency: 2 }),
    ).retrieve('apixaban dose')
  ).passages;
  const or = (
    await keywordsOf(database, (index) => new OrMatch(index)).retrieve(
      'apixaban dose',
    )
  ).passages;

  // Assert
  assert.deepEqual(ids(results), ['r1', 'r2']);
  assert.ok((results[0]?.score ?? 0) > (results[1]?.score ?? 0));
  assert.ok(results.every(({ score }) => Number.isFinite(score)));
  assert.deepEqual(ids(or).toSorted(), ['c1', 'c2', 'c3', 'r1', 'r2']);
});

test('a word in as many passages as cutoffFrequency is rare and a word in one more passage is common', async () => {
  // Arrange: 'twice' is in 2 passages, 'thrice' in 3.
  using database = contract([
    { id: 't1', text: 'twice thrice' },
    { id: 't2', text: 'twice' },
    { id: 'h1', text: 'thrice' },
    { id: 'h2', text: 'thrice' },
  ]);

  // Act
  const results = (
    await keywordsOf(
      database,
      (index) => new CommonTermsMatch(index, { cutoffFrequency: 2 }),
    ).retrieve('twice thrice')
  ).passages;

  // Assert: 'twice' finds, 'thrice' only scores.
  assert.deepEqual(ids(results), ['t1', 't2']);
});

test('a query of only words in more passages than cutoffFrequency runs as their AND', async () => {
  // Arrange: 'rotate' and 'signing' are in 2 passages each.
  using database = contract([
    { id: 'both', text: 'rotate the signing key' },
    { id: 'rotate', text: 'rotate logs daily' },
    { id: 'signing', text: 'signing certificates' },
  ]);

  // Act
  const results = (
    await keywordsOf(
      database,
      (index) => new CommonTermsMatch(index, { cutoffFrequency: 1 }),
    ).retrieve('rotate signing')
  ).passages;

  // Assert
  assert.deepEqual(ids(results), ['both']);
});

test('a keyword is counted as one phrase, so a phrase in no more passages than cutoffFrequency is rare though each of its words is common', async () => {
  // Arrange: 'heart' and 'failure' are in 4 passages each, the phrase
  // 'heart failure' in 2, and 'dose' in 3.
  using database = contract([
    { id: 'p1', text: 'heart failure dose' },
    { id: 'p2', text: 'heart failure treated' },
    { id: 'p3', text: 'failure of the heart dose' },
    { id: 'p4', text: 'heart and failure dose' },
  ]);

  // Act
  const results = (
    await keywordsOf(
      database,
      (index) => new CommonTermsMatch(index, { cutoffFrequency: 2 }),
    ).retrieve({ query: 'q', keywords: ['heart failure', 'dose'] })
  ).passages;

  // Assert
  assert.deepEqual(ids(results), ['p1', 'p2']);
});

test('a cutoffFrequency under 1 is a share of the passages that the index holds', async () => {
  // Arrange: 4 passages; 'twice' is in 2, 'thrice' in 3.
  using database = contract([
    { id: 't1', text: 'twice thrice' },
    { id: 't2', text: 'twice' },
    { id: 'h1', text: 'thrice' },
    { id: 'h2', text: 'thrice' },
  ]);
  const search = async (cutoffFrequency: number) =>
    ids(
      (
        await keywordsOf(
          database,
          (index) => new CommonTermsMatch(index, { cutoffFrequency }),
        ).retrieve('twice thrice')
      ).passages,
    );

  // Act
  const results = { half: await search(0.5), most: await search(0.75) };

  // Assert: half is 2 passages, so 'thrice' is common; 3 of 4 holds both.
  // N = 4 and avgdl = 5 / 4. The idf of 'twice' (in 2) is ln 2 = 0.6931 and
  // of 'thrice' (in 3) ln(1 + 1.5 / 3.5) = 0.3567. At k1 1.2 and b 0.75, t1
  // (2 words, both) scores 1.0498 / 2.74 = 0.3831, t2 (1 word) 0.6931 / 2.02
  // = 0.3431, and h1 and h2 0.3567 / 2.02 = 0.1766 each.
  assert.deepEqual(results, {
    half: ['t1', 't2'],
    most: ['t1', 't2', 'h1', 'h2'],
  });
});

test('under a cutoffFrequency of 20,000 a word in 20,000 passages is rare and a word in 20,001 is common', async () => {
  // Arrange: 'common' is in 20,001 passages, 'edge' in 20,000, 'rare' in 2.
  using database = contract([
    { id: 'rare', text: 'rare words' },
    { id: 'rare common', text: 'rare common' },
    ...Array.from({ length: 20_000 }, (_, i) => ({
      id: `c${String(i)}`,
      text: 'common edge',
    })),
  ]);
  const retriever = keywordsOf(
    database,
    (index) => new CommonTermsMatch(index, { cutoffFrequency: 20_000 }),
  );

  // Act
  const common = (await retriever.retrieve('rare common')).passages;
  const edge = (await retriever.retrieve('rare edge')).passages;

  // Assert: 'common' only adds to the score of the passages 'rare' finds;
  // 'edge' finds passages of its own, so the OR fills the 10 of topK.
  assert.deepEqual(ids(common), ['rare common', 'rare']);
  assert.equal(edge.length, 10);
});

void test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY], (value) =>
  test(`a cutoffFrequency of ${value}, which is not a positive finite number, is refused with a RangeError when CommonTermsMatch is made`, () => {
    // Arrange
    using database = contract([]);

    // Act
    const make = () =>
      keywordsOf(
        database,
        (index) => new CommonTermsMatch(index, { cutoffFrequency: value }),
      );

    // Assert
    assert.throws(
      make,
      new RangeError(
        `The cutoffFrequency of CommonTermsMatch is a positive finite number, not ${String(value)}`,
      ),
    );
  }),
);

void test.each([-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY], (topK) =>
  test(`a topK of ${topK} in the call is a RangeError before any statement runs, as Elasticsearch refuses a bad size`, async () => {
    // Arrange: the authorizer sees each statement that SQLite compiles after
    // the keyword index has loaded its native library.
    using database = contract([{ id: 'k', text: 'rotate the signing key' }]);
    const retriever = new SqliteBM25Retriever({
      matching: new CommonTermsMatch(
        new SqliteKeywordIndex({
          store: new SqlitePassageStore({
            database,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passages_fts',
        }),
        { cutoffFrequency: 20_000 },
      ),
    });
    const statements: number[] = [];
    database.setAuthorizer((action) => {
      statements.push(action);
      return constants.SQLITE_OK;
    });

    // Act
    const call = retriever.retrieve('rotate key', { topK });

    // Assert
    await assert.rejects(call, {
      name: 'RangeError',
      message: `The topK is a whole number of 0 or more, not ${topK}`,
    });
    // A length, not deepEqual: deepEqual would narrow statements to never[].
    assert.equal(statements.length, 0);
  }),
);

test("a topK of 0 in the call gives no passages, as Elasticsearch's size 0", async () => {
  // Arrange
  using database = contract([{ id: 'k', text: 'rotate the signing key' }]);
  const retriever = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(
      new SqliteKeywordIndex({
        store: new SqlitePassageStore({
          database,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
        table: 'docs_passages_fts',
      }),
      { cutoffFrequency: 20_000 },
    ),
  });

  // Act
  const result = await retriever.retrieve('rotate key', { topK: 0 });

  // Assert
  assert.deepEqual(result.passages, []);
});

// The contract with several passages in a source, as elt writes a source's
// parts: each passage of a source at the next seq.
function sources(
  passages: readonly (KeywordPassage & { readonly source: string })[],
): DatabaseSync {
  const database = open(':memory:', { allowExtension: true });
  database.exec(keywordContractSchema);
  const part = database.prepare(
    'INSERT INTO docs_parts VALUES (?, ?, 0, ?, ?, ?)',
  );
  const keyword = database.prepare(
    'INSERT INTO docs_keywords (id, source, seq, text) VALUES (?, ?, ?, ?)',
  );
  const seqs = new Map<string, number>();
  for (const passage of passages) {
    const seq = seqs.get(passage.source) ?? 0;
    seqs.set(passage.source, seq + 1);
    part.run(
      passage.source,
      seq,
      passage.text.length,
      passage.text,
      passage.product ?? null,
    );
    keyword.run(passage.id, passage.source, seq, passage.text);
  }
  return database;
}

// The index of the contract, over its passages, whose metadata is read as is.
const indexOf = (database: DatabaseSync) =>
  new SqliteKeywordIndex({
    store: new SqlitePassageStore({
      database,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_passages_fts',
  });

// Passages that hold no term of the queries; they add to N and to the
// words of the index.
const filler = Array.from({ length: 20 }, (_, i) => ({
  id: `f${String(i).padStart(2, '0')}`,
  source: `F${i}`,
  text: 'nothing here at all',
}));

test('under a FieldCollapse on source, topK counts sources, not passages: where the 4 best passages are of one source, a topK of 3 gives the best passage of each of 3 sources, with the score of that passage and the source it stands for (#6863)', async () => {
  // Arrange: a1..a4 of source A outrank b1 and c1.
  const corpus = [
    { id: 'a1', source: 'A', text: 'rotate rotate rotate rotate' },
    { id: 'a2', source: 'A', text: 'rotate rotate rotate' },
    { id: 'a3', source: 'A', text: 'rotate rotate rotate the' },
    { id: 'a4', source: 'A', text: 'rotate rotate the key' },
    { id: 'b1', source: 'B', text: 'rotate the signing key' },
    { id: 'c1', source: 'C', text: 'rotate the signing key now' },
    ...filler,
  ];
  using database = sources(corpus);
  const index = indexOf(database);
  const plain = new SqliteBM25Retriever({ matching: new OrMatch(index) });
  const bySource = new SqliteBM25Retriever({
    matching: new OrMatch(index),
    grouping: new FieldCollapse({ field: 'source' }),
  });

  // Act
  const passages = (await plain.retrieve('rotate', { topK: 3 })).passages;
  const heads = (await bySource.retrieve('rotate', { topK: 3 })).passages;

  // Assert
  assert.deepEqual(ids(passages), ['a1', 'a2', 'a3']);
  const scores = lucene(corpus, 'rotate');
  const score = (id: string) => scores.get(id) ?? Number.NaN;
  assert.deepEqual(
    heads.map(({ passage, collapse }) => [passage.id, collapse]),
    [
      ['a1', { field: 'source', nullPolicy: 'collapse', values: ['A'] }],
      ['b1', { field: 'source', nullPolicy: 'collapse', values: ['B'] }],
      ['c1', { field: 'source', nullPolicy: 'collapse', values: ['C'] }],
    ],
  );
  assertScores(
    heads.map(({ passage, score: value }) => [passage.id, value]),
    [
      ['a1', score('a1')],
      ['b1', score('b1')],
      ['c1', score('c1')],
    ],
  );
  assert.deepEqual(heads[1]?.passage, {
    id: 'b1',
    text: 'rotate the signing key',
    source: 'B',
    seq: 0,
    start: 0,
    end: 22,
    metadata: { product: null },
  });
});

test('a SumScore ranks a source by the sum of the scores of its passages, so many good passages outrank one better passage, which MaxScore, the default, ranks first', async () => {
  // Arrange: m1 is the best passage; source S has three that are each worse.
  const corpus = [
    { id: 'm1', source: 'M', text: 'rotate rotate rotate' },
    { id: 's1', source: 'S', text: 'rotate the key' },
    { id: 's2', source: 'S', text: 'rotate the signing key' },
    { id: 's3', source: 'S', text: 'rotate a key' },
    ...filler,
  ];
  using database = sources(corpus);
  const index = indexOf(database);
  const byBest = new SqliteBM25Retriever({
    matching: new OrMatch(index),
    grouping: new FieldCollapse({ field: 'source' }),
  });
  const bySum = new SqliteBM25Retriever({
    matching: new OrMatch(index),
    grouping: new FieldCollapse({
      field: 'source',
      groupScore: new SumScore(),
    }),
  });

  // Act
  const best = (await byBest.retrieve('rotate')).passages;
  const summed = (await bySum.retrieve('rotate')).passages;

  // Assert
  const scores = lucene(corpus, 'rotate');
  const score = (id: string) => scores.get(id) ?? Number.NaN;
  assertScores(
    best.map(({ passage, score: value }) => [passage.id, value]),
    [
      ['m1', score('m1')],
      ['s1', score('s1')],
    ],
  );
  assertScores(
    summed.map(({ passage, score: value }) => [passage.id, value]),
    [
      ['s1', score('s1') + score('s2') + score('s3')],
      ['m1', score('m1')],
    ],
  );
});

test('a FieldCollapse over another collapses the heads of the level below by their scores, and each head carries the value it stands for at each level', async () => {
  // Arrange: sources S1 and S2 are of product p, S3 of product q. Under a
  // sum S1 outranks S2, whose one passage is the best of all.
  const corpus = [
    { id: 's1a', source: 'S1', product: 'p', text: 'rotate the key' },
    { id: 's1b', source: 'S1', product: 'p', text: 'rotate a key' },
    { id: 's2a', source: 'S2', product: 'p', text: 'rotate rotate rotate' },
    {
      id: 's3a',
      source: 'S3',
      product: 'q',
      text: 'rotate the signing key now',
    },
    ...filler,
  ];
  using database = sources(corpus);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
    grouping: new FieldCollapse({
      field: 'metadata.product',
      over: new FieldCollapse({ field: 'source', groupScore: new SumScore() }),
    }),
  });

  // Act
  const heads = (await retriever.retrieve('rotate')).passages;

  // Assert
  const scores = lucene(corpus, 'rotate');
  const score = (id: string) => scores.get(id) ?? Number.NaN;
  assert.ok(score('s1a') + score('s1b') > score('s2a'));
  assert.deepEqual(
    heads.map(({ passage, collapse }) => [passage.id, collapse]),
    [
      [
        's1a',
        {
          field: 'metadata.product',
          nullPolicy: 'collapse',
          values: ['p'],
          over: { field: 'source', nullPolicy: 'collapse', values: ['S1'] },
        },
      ],
      [
        's3a',
        {
          field: 'metadata.product',
          nullPolicy: 'collapse',
          values: ['q'],
          over: { field: 'source', nullPolicy: 'collapse', values: ['S3'] },
        },
      ],
    ],
  );
  assert.ok(
    Math.abs((heads[0]?.score ?? 0) - (score('s1a') + score('s1b'))) <= 1e-12,
  );
});

test('the filter selects the passages before they are grouped, so a passage that the filter drops heads no group and the next passage of its group heads it', async () => {
  // Arrange
  using database = sources([
    { id: 'a1', source: 'A', product: 'old', text: 'rotate rotate rotate' },
    { id: 'a2', source: 'A', product: 'new', text: 'rotate the key' },
    { id: 'b1', source: 'B', product: 'new', text: 'rotate the signing key' },
    ...filler,
  ]);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
    grouping: new FieldCollapse({ field: 'source' }),
  });

  // Act
  const heads = (
    await retriever.retrieve('rotate', {
      filter: { field: 'metadata.product', operator: '==', value: 'new' },
    })
  ).passages;

  // Assert
  assert.deepEqual(ids(heads), ['a2', 'b1']);
});

test('under a grouping CommonTermsMatch counts groups, not passages: a word in many passages of one source is rare, a word in passages of as many sources as the cutoff and more is common, and a share is of the groups', async () => {
  // Arrange: 'dose' is in 3 passages of source D; 'apixaban' in one passage
  // of each of X and Y; F holds 5 passages of neither. Of 10 passages a
  // share of 0.25 is 2.5, so 'dose' is common and 'apixaban' rare; of the 4
  // sources it is 1, so 'dose' is rare and 'apixaban' common.
  using database = sources([
    { id: 'd1', source: 'D', text: 'dose' },
    { id: 'd2', source: 'D', text: 'dose missed' },
    { id: 'd3', source: 'D', text: 'dose timing' },
    { id: 'x1', source: 'X', text: 'apixaban' },
    { id: 'y1', source: 'Y', text: 'apixaban twice' },
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `f${i}`,
      source: 'F',
      text: 'nothing here',
    })),
  ]);
  const index = indexOf(database);
  const match = new CommonTermsMatch(index, { cutoffFrequency: 0.25 });
  const plain = new SqliteBM25Retriever({ matching: match });
  const bySource = new SqliteBM25Retriever({
    matching: match,
    grouping: new FieldCollapse({ field: 'source' }),
  });

  // Act
  const passages = (await plain.retrieve('dose apixaban')).passages;
  const heads = (await bySource.retrieve('dose apixaban')).passages;

  // Assert
  assert.deepEqual(ids(passages).toSorted(), ['x1', 'y1']);
  assert.deepEqual(
    heads.map(({ collapse }) => collapse.values),
    [['D']],
  );
});

test('a passage that heads several groups of a multi-valued field carries their values best group first, and the score of its best group', async () => {
  // Arrange: h1 is in groups z and a, z2 in z only, so under a sum z
  // outranks a, and h1, the best passage, heads both.
  const corpus = [
    {
      id: 'h1',
      source: 'H',
      product: '["z","a"]',
      text: 'rotate rotate rotate',
    },
    { id: 'z2', source: 'Z', product: '["z"]', text: 'rotate the key' },
    ...filler,
  ];
  using database = sources(corpus);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
    grouping: new FieldCollapse({
      field: 'metadata.product',
      groupScore: new SumScore(),
    }),
  });

  // Act
  const heads = (await retriever.retrieve('rotate')).passages;

  // Assert
  const scores = lucene(corpus, 'rotate');
  assert.deepEqual(
    heads.map(({ passage, collapse }) => [passage.id, collapse]),
    [
      [
        'h1',
        {
          field: 'metadata.product',
          nullPolicy: 'collapse',
          values: ['z', 'a'],
        },
      ],
    ],
  );
  assert.ok(
    Math.abs(
      (heads[0]?.score ?? 0) -
        ((scores.get('h1') ?? Number.NaN) + (scores.get('z2') ?? Number.NaN)),
    ) <= 1e-12,
  );
});

test('under InnerHits a keyword retriever gives each head it gives the other passages of its group, best first, at most size of them, and the total of them all', async () => {
  // Arrange: a1..a4 of source A outrank b1 and c1.
  const corpus = [
    { id: 'a1', source: 'A', text: 'rotate rotate rotate rotate' },
    { id: 'a2', source: 'A', text: 'rotate rotate rotate' },
    { id: 'a3', source: 'A', text: 'rotate rotate rotate the' },
    { id: 'a4', source: 'A', text: 'rotate rotate the key' },
    { id: 'b1', source: 'B', text: 'rotate the signing key' },
    { id: 'c1', source: 'C', text: 'rotate the signing key now' },
    ...filler,
  ];
  using database = sources(corpus);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
    grouping: new InnerHits({
      over: new FieldCollapse({ field: 'source' }),
      size: 2,
    }),
  });

  // Act
  const heads = (await retriever.retrieve('rotate', { topK: 2 })).passages;

  // Assert
  const scores = lucene(corpus, 'rotate');
  const score = (id: string) => scores.get(id) ?? Number.NaN;
  assert.deepEqual(
    heads.map(({ passage, innerHits }) => [
      passage.id,
      innerHits.hits.map((member) => member.passage.id),
      innerHits.total,
    ]),
    [
      ['a1', ['a2', 'a3'], 3],
      ['b1', [], 0],
    ],
  );
  assertScores(
    heads.flatMap(({ passage, score: value, innerHits }) => [
      [passage.id, value],
      ...innerHits.hits.map((member): [string, number | undefined] => [
        member.passage.id,
        member.score,
      ]),
    ]),
    [
      ['a1', score('a1')],
      ['a2', score('a2')],
      ['a3', score('a3')],
      ['b1', score('b1')],
    ],
  );
  assert.ok(score('a3') > score('a4'));
});

// The 4 passages of the review of #7499. N = 4 and avgdl = 25 / 4 = 6.25;
// p1 to p4 hold 9, 3, 2 and 11 words. memory is in 3 passages, so its idf is
// ln(1 + 1.5 / 3.5) = 0.3566749439387324; cache is in 2, so its idf is
// ln(1 + 2.5 / 2.5) = 0.6931471805599453. Each score is Lucene's
// BM25Similarity: idf * f / (f + k1 * (1 - b + b * D / avgdl)), added over the
// words of the query that the passage holds.
const review = [
  { id: 'p1', text: 'cache eviction policy notes for the server pool here' },
  { id: 'p2', text: 'memory cache memory' },
  { id: 'p3', text: 'memory pressure' },
  {
    id: 'p4',
    text: 'notes about the memory of the long running server process today',
  },
];

// The scores of 'memory cache' at k1 1.2 and b 0.75, best first.
const memoryCache = [
  ['p2', 0.66130948722808358],
  ['p1', 0.26700584767332253],
  ['p3', 0.22460638787073828],
  ['p4', 0.12367369762091969],
] as const;

void test.each(
  [
    ['the defaults, k1 1.2 and b 0.75', {}, memoryCache],
    [
      'k1 0.9 and b 0.4',
      { k1: 0.9, b: 0.4 },
      [
        ['p2', 0.66764363467140364],
        ['p1', 0.33674076008547671],
        ['p3', 0.21548752050430908],
        ['p4', 0.16409410376275874],
      ],
    ],
    [
      'k1 1.2 and b 0',
      { k1: 1.2, b: 0 },
      [
        ['p2', 0.53798874021622822],
        ['p1', 0.31506690025452055],
        ['p3', 0.16212497451760563],
        ['p4', 0.16212497451760563],
      ],
    ],
    [
      'k1 1.2 and b 1',
      { k1: 1.2, b: 1 },
      [
        ['p2', 0.7167357411880122],
        ['p3', 0.25771310978232109],
        ['p1', 0.25408620988267794],
        ['p4', 0.11461277118853869],
      ],
    ],
  ] as const,
  ([name, settings, expected]) =>
    test(`at ${name}, each passage scores what Lucene's BM25Similarity gives it`, async () => {
      // Arrange
      using database = contract(review);
      const retriever = new SqliteBM25Retriever({
        matching: new OrMatch(indexOf(database)),
        ...settings,
      });

      // Act
      const results = (await retriever.retrieve('memory cache')).passages;

      // Assert
      assertScores(
        results.map(({ passage, score }) => [passage.id, score]),
        expected,
      );
    }),
);

test('a passage that holds the rarer word ranks above a passage that holds the more common one, where FTS5 bm25() ranked them the other way (#7499)', async () => {
  // Arrange: p1 holds only cache (in 2 of 4), p3 only memory (in 3 of 4).
  using database = contract(review);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
  });

  // Act
  const results = (await retriever.retrieve('memory cache')).passages;

  // Assert
  assert.deepEqual(ids(results), ['p2', 'p1', 'p3', 'p4']);
});

test('a word in half of the passages or more adds a positive score, where FTS5 bm25() gave it about 0', async () => {
  // Arrange: memory is in 3 of 4 passages; bm25() gave p2 1.7e-6.
  using database = contract(review);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
  });

  // Act
  const results = (await retriever.retrieve('memory')).passages;

  // Assert
  const p2 = results.find(({ passage }) => passage.id === 'p2')?.score ?? 0;
  assert.ok(p2 > 0.1, `p2: ${p2}`);
});

test('b sets how much the length of a passage lowers its score: at 0 a passage of 2 words and one of 11 tie, at 1 the shorter scores more than twice the longer', async () => {
  // Arrange: p3 (2 words) and p4 (11 words) each hold memory once.
  using database = contract(review);
  const index = indexOf(database);
  const at = (b: number) =>
    new SqliteBM25Retriever({ matching: new OrMatch(index), b });
  const score = (
    results: readonly { passage: { id: string }; score: number }[],
    id: string,
  ) => results.find(({ passage }) => passage.id === id)?.score ?? Number.NaN;

  // Act
  const none = (await at(0).retrieve('memory')).passages;
  const full = (await at(1).retrieve('memory')).passages;

  // Assert
  assert.equal(score(none, 'p3'), score(none, 'p4'));
  assert.ok(
    score(full, 'p3') > 2 * score(full, 'p4'),
    `p3 ${score(full, 'p3')}, p4 ${score(full, 'p4')}`,
  );
});

void test.each(
  [
    [
      { k1: -1 },
      'The k1 of SqliteBM25Retriever is a finite number of 0 or more, not -1',
    ],
    [
      { k1: Number.NaN },
      'The k1 of SqliteBM25Retriever is a finite number of 0 or more, not NaN',
    ],
    [
      { k1: Number.POSITIVE_INFINITY },
      'The k1 of SqliteBM25Retriever is a finite number of 0 or more, not Infinity',
    ],
    [
      { b: -0.1 },
      'The b of SqliteBM25Retriever is a number from 0 to 1, not -0.1',
    ],
    [
      { b: 1.1 },
      'The b of SqliteBM25Retriever is a number from 0 to 1, not 1.1',
    ],
    [
      { b: Number.NaN },
      'The b of SqliteBM25Retriever is a number from 0 to 1, not NaN',
    ],
  ] as const,
  ([settings, message]) =>
    test(`${Object.entries(settings)
      .map(([name, value]) => `a ${name} of ${String(value)}`)
      .join()}, out of its range, is refused with a RangeError when SqliteBM25Retriever is made`, () => {
      // Arrange
      using database = contract(review);
      const index = indexOf(database);

      // Act
      const make = () =>
        new SqliteBM25Retriever({ matching: new OrMatch(index), ...settings });

      // Assert
      assert.throws(make, new RangeError(message));
    }),
);

void test.each(
  [
    [
      'AndMatch',
      (index: SqliteKeywordIndex) => new AndMatch(index),
      [memoryCache[0]],
    ],
    [
      'CommonTermsMatch of only common words, which runs as their AND',
      (index: SqliteKeywordIndex) =>
        new CommonTermsMatch(index, { cutoffFrequency: 1 }),
      [memoryCache[0]],
    ],
    [
      'CommonTermsMatch of only rare words, which runs as their OR',
      (index: SqliteKeywordIndex) =>
        new CommonTermsMatch(index, { cutoffFrequency: 20_000 }),
      memoryCache,
    ],
  ] as const,
  ([name, match, expected]) =>
    test(`under ${name}, each word of the query adds to the score, as under OrMatch`, async () => {
      // Arrange
      using database = contract(review);
      const retriever = new SqliteBM25Retriever({
        matching: match(indexOf(database)),
      });

      // Act
      const results = (await retriever.retrieve('memory cache')).passages;

      // Assert
      assertScores(
        results.map(({ passage, score }) => [passage.id, score]),
        expected,
      );
    }),
);

test('under CommonTermsMatch a rare word and a common word each add to the score once, so a passage scores what OrMatch gives it, where FTS5 bm25() added the rare word twice', async () => {
  // Arrange: with a cutoffFrequency of 2, a (in r1 and r2) is rare and d (in
  // r2, r3 and r4) is common, so a finds r1 and r2 and d only adds to r2.
  using database = contract([
    { id: 'r1', text: 'a b c' },
    { id: 'r2', text: 'a d' },
    { id: 'r3', text: 'c d' },
    { id: 'r4', text: 'd e' },
    { id: 'r5', text: 'e f' },
  ]);
  const index = indexOf(database);
  const common = new SqliteBM25Retriever({
    matching: new CommonTermsMatch(index, { cutoffFrequency: 2 }),
  });
  const or = new SqliteBM25Retriever({ matching: new OrMatch(index) });

  // Act
  const results = (await common.retrieve('a d')).passages;
  const all = (await or.retrieve('a d')).passages;

  // Assert
  assert.deepEqual(
    results.map(({ passage, score }) => [passage.id, score]),
    all
      .filter(({ passage }) => ['r1', 'r2'].includes(passage.id))
      .map(({ passage, score }) => [passage.id, score]),
  );
  assert.deepEqual(ids(results), ['r2', 'r1']);
});

test('a word that the query repeats adds to the score once for each repeat', async () => {
  // Arrange: p2 holds memory twice in 3 words, so memory adds
  // 0.3566749439387324 * 2 / (2 + 1.2 * (0.25 + 0.75 * 3 / 6.25)) to it.
  using database = contract(review);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
  });

  // Act
  const results = (await retriever.retrieve('memory memory cache')).passages;

  // Assert
  const p2 = results.find(({ passage }) => passage.id === 'p2')?.score ?? 0;
  const expected =
    memoryCache[0][1] + (0.3566749439387324 * 2) / (2 + 1.2 * 0.61);
  assert.ok(Math.abs(p2 - expected) <= 1e-12, `${p2} against ${expected}`);
});

test('two keyword indexes over one store score alike', async () => {
  // Arrange
  using database = contract(review);
  const first = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
  });
  const second = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
  });

  // Act
  const one = (await first.retrieve('memory cache')).passages;
  const two = (await second.retrieve('memory cache')).passages;

  // Assert
  assert.deepEqual(two, one);
  assertScores(
    two.map(({ passage, score }) => [passage.id, score]),
    memoryCache,
  );
});

test('a k1 of 0 is taken, and each passage scores the idf of each word it holds, whatever its count and length', async () => {
  // Arrange
  using database = contract(review);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
    k1: 0,
  });

  // Act
  const results = (await retriever.retrieve('memory cache')).passages;

  // Assert: f / (f + 0) is 1 for a word the passage holds.
  assertScores(
    results.map(({ passage, score }) => [passage.id, score]),
    [
      ['p2', 0.6931471805599453 + 0.3566749439387324],
      ['p1', 0.6931471805599453],
      ['p3', 0.3566749439387324],
      ['p4', 0.3566749439387324],
    ],
  );
});

void test.each(
  [
    ['no grouping', undefined],
    ['a FieldCollapse on source', new FieldCollapse({ field: 'source' })],
    [
      'InnerHits over a FieldCollapse on source',
      new InnerHits({ over: new FieldCollapse({ field: 'source' }), size: 1 }),
    ],
  ] as const,
  ([name, grouping]) =>
    test(`under ${name}, a retriever made before the host closes its connection and opens it again still scores each passage what Lucene's BM25Similarity gives it`, async () => {
      // Arrange: the open connection is a new SQLite connection on the same
      // DatabaseSync, without retrieval_bm25, and in memory it starts empty.
      // Each passage of review has a source of its own, so a head is a passage.
      using database = contract(review);
      const retriever = new SqliteBM25Retriever({
        matching: new OrMatch(indexOf(database)),
        grouping,
      });
      database.close();
      database.open();
      writeKeywordContract(database, review);

      // Act
      const results = (await retriever.retrieve('memory cache')).passages;

      // Assert
      assertScores(
        results.map(({ passage, score }) => [passage.id, score]),
        memoryCache,
      );
    }),
);

test('a retrieve loads the native library only into a connection that lacks retrieval_bm25: after a reopen the first retrieve loads it and the next loads nothing', async () => {
  // Arrange: the authorizer sees each function that SQLite compiles a call
  // of, and the load compiles one, SELECT fts5(?1).
  using database = contract(review);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
  });
  database.close();
  database.open();
  writeKeywordContract(database, review);
  const functions: (string | null)[] = [];
  database.setAuthorizer((action, _table, name) => {
    if (action === constants.SQLITE_FUNCTION) functions.push(name);
    return constants.SQLITE_OK;
  });

  // Act
  await retriever.retrieve('memory cache');
  const first = functions.splice(0);
  await retriever.retrieve('memory cache');
  const next = functions.splice(0);

  // Assert
  assert.ok(first.includes('fts5'), first.join());
  assert.ok(next.includes('retrieval_bm25'), next.join());
  assert.ok(!next.includes('fts5'), next.join());
});

void test.each([Number.NaN, 0, -1, 1.5], (scored) =>
  test(`a host SqliteMatch whose hits give a scored of ${scored}, not a whole number of 1 or more, rejects with a RangeError that names it before any statement runs`, async () => {
    // Arrange: the authorizer sees each statement that SQLite compiles.
    using database = contract(review);
    const index = indexOf(database);
    const retriever = new SqliteBM25Retriever({
      matching: { index, hits: () => ({ match: '"memory"', scored }) },
    });
    const statements: number[] = [];
    database.setAuthorizer((action) => {
      statements.push(action);
      return constants.SQLITE_OK;
    });

    // Act
    const call = retriever.retrieve('memory');

    // Assert
    await assert.rejects(call, {
      name: 'RangeError',
      message: `The scored of the hits of a SqliteMatch is a whole number of 1 or more, not ${scored}`,
    });
    // A length, not deepEqual: deepEqual would narrow statements to never[].
    assert.equal(statements.length, 0);
  }),
);

// Passages of two columns, title and body, as a host such as agent-backlog
// indexes its items: an FTS5 table fts5(title, body) over its keywords.
const fieldedCorpus = [
  { id: 't1', title: 'cache eviction', body: 'notes on the server pool' },
  { id: 't2', title: 'server notes', body: 'cache cache eviction policy' },
  { id: 't3', title: 'memory pressure', body: 'the cache of the server' },
  { id: 't4', title: 'release notes', body: 'nothing about it' },
];

/** Writes the passages of two columns into the database, each of its own source, and gives the keyword index over them. */
function fielded(
  database: DatabaseSync,
  passages: readonly {
    readonly id: string;
    readonly title: string;
    readonly body: string;
  }[] = fieldedCorpus,
): SqliteKeywordIndex {
  database.exec(`
    CREATE TABLE docs_keywords (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, source TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL) STRICT;
    CREATE VIRTUAL TABLE docs_fielded_fts USING fts5(title, body, content = 'docs_keywords');
    CREATE TRIGGER docs_keywords_ai AFTER INSERT ON docs_keywords BEGIN INSERT INTO docs_fielded_fts (rowid, title, body) VALUES (new.rowid, new.title, new.body); END;
    CREATE VIEW docs_passages AS SELECT rowid AS rowid, id, source, 0 AS seq, 0 AS start, length(body) AS "end", body AS text, title FROM docs_keywords;
  `);
  const keyword = database.prepare(
    'INSERT INTO docs_keywords (id, source, title, body) VALUES (?, ?, ?, ?)',
  );
  for (const { id, title, body } of passages)
    keyword.run(id, `doc-${id}`, title, body);
  return new SqliteKeywordIndex({
    store: new SqlitePassageStore({
      database,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_fielded_fts',
  });
}

/** A host match: OrMatch's hits, with the column weights given. */
const weighted = (
  index: SqliteKeywordIndex,
  weights: readonly number[],
): SqliteMatch<Metadata> => ({
  index,
  hits: (query) => {
    const hits = new OrMatch(index).hits(query);
    return hits === 'none' ? hits : { ...hits, weights };
  },
});

// The scores of 'cache eviction' over fieldedCorpus at k1 1.2 and b 0.75, by
// hand, as FTS5's bm25(index, w1, w2) weights columns: for each word,
// idf * f / (f + k1 * (1 - b + b * D / avgdl)), with
// f = w1 * (its count in title) + w2 * (its count in body), and D the words
// of title and body together. N = 4 and avgdl = 25 / 4 = 6.25; t1, t2 and t3
// hold 7, 6 and 7 words. cache is in 3 passages, so its idf is
// ln(1 + 1.5 / 3.5) = 0.3566749439387324; eviction is in 2, so its idf is
// ln(1 + 2.5 / 2.5) = 0.6931471805599453. t1 holds both once in title, t2
// cache twice and eviction once in body, t3 cache once in body. Best first.
const titleAsBody = [
  ['t2', 0.545766554166808],
  ['t1', 0.4548622723131186],
  ['t3', 0.1545385372351527],
] as const;
const titleTwice = [
  ['t1', 0.6347171248480519],
  ['t2', 0.545766554166808],
  ['t3', 0.1545385372351527],
] as const;
const titleTenfold = [
  ['t1', 0.92838886142437],
  ['t2', 0.545766554166808],
  ['t3', 0.1545385372351527],
] as const;

void test.each(
  [
    [
      'OrMatch, which gives no weights',
      (index: SqliteKeywordIndex) => new OrMatch(index),
      titleAsBody,
    ],
    [
      'weights 1 and 1',
      (index: SqliteKeywordIndex) => weighted(index, [1, 1]),
      titleAsBody,
    ],
    [
      'weights 2 and 1',
      (index: SqliteKeywordIndex) => weighted(index, [2, 1]),
      titleTwice,
    ],
    [
      'the weight 2 alone, so body weighs 1',
      (index: SqliteKeywordIndex) => weighted(index, [2]),
      titleTwice,
    ],
    [
      'weights 10 and 1',
      (index: SqliteKeywordIndex) => weighted(index, [10, 1]),
      titleTenfold,
    ],
    [
      'weights 0 and 1, so a word in title adds nothing',
      (index: SqliteKeywordIndex) => weighted(index, [0, 1]),
      [
        ['t2', 0.545766554166808],
        ['t3', 0.1545385372351527],
        ['t1', 0],
      ],
    ],
  ] as const,
  ([name, match, expected]) =>
    test(`under ${name}, each passage of two columns scores BM25 with each column's count of a word times its weight`, async () => {
      // Arrange
      using database = open(':memory:', { allowExtension: true });
      const retriever = new SqliteBM25Retriever({
        matching: match(fielded(database)),
      });

      // Act
      const results = (await retriever.retrieve('cache eviction')).passages;

      // Assert
      assertScores(
        results.map(({ passage, score }) => [passage.id, score]),
        expected,
      );
    }),
);

test('a host match that weighs title 10 and body 1 ranks a passage that holds the word in its title above one that holds it in its body, which the two tie without weights', async () => {
  // Arrange: a and b have the same length and hold rotate once each.
  using database = open(':memory:', { allowExtension: true });
  const index = fielded(database, [
    { id: 'a', title: 'logs', body: 'rotate daily' },
    { id: 'b', title: 'rotate', body: 'logs daily' },
    { id: 'c', title: 'nothing', body: 'here at all' },
  ]);

  // Act
  const plain = (
    await new SqliteBM25Retriever({ matching: new OrMatch(index) }).retrieve(
      'rotate',
    )
  ).passages;
  const titled = (
    await new SqliteBM25Retriever({
      matching: weighted(index, [10, 1]),
    }).retrieve('rotate')
  ).passages;

  // Assert
  assert.deepEqual(ids(plain), ['a', 'b']);
  assert.equal(plain[0]?.score, plain[1]?.score);
  assert.deepEqual(ids(titled), ['b', 'a']);
});

void test.each(
  [
    ['no grouping', undefined],
    ['a FieldCollapse on source', new FieldCollapse({ field: 'source' })],
    [
      'InnerHits over a FieldCollapse on source',
      new InnerHits({ over: new FieldCollapse({ field: 'source' }), size: 1 }),
    ],
  ] as const,
  ([name, grouping]) =>
    test(`under ${name}, after the host closes its connection and opens it again, the column weights of a host match score each passage`, async () => {
      // Arrange: the open connection is a new SQLite connection on the same
      // DatabaseSync, without retrieval_bm25, and in memory it starts empty.
      // Each passage has a source of its own, so a head is a passage.
      using database = open(':memory:', { allowExtension: true });
      const retriever = new SqliteBM25Retriever({
        matching: weighted(fielded(database), [10, 1]),
        grouping,
      });
      database.close();
      database.open();
      fielded(database);

      // Act
      const results = (await retriever.retrieve('cache eviction')).passages;

      // Assert
      assertScores(
        results.map(({ passage, score }) => [passage.id, score]),
        titleTenfold,
      );
    }),
);

void test.each([Number.NaN, -1, Number.POSITIVE_INFINITY], (weight) =>
  test(`a host SqliteMatch whose hits give a weight of ${weight}, not a finite number of 0 or more, rejects with a RangeError that names it before any statement runs`, async () => {
    // Arrange: the authorizer sees each statement that SQLite compiles.
    using database = open(':memory:', { allowExtension: true });
    const index = fielded(database);
    const retriever = new SqliteBM25Retriever({
      matching: {
        index,
        hits: () => ({ match: '"cache"', scored: 1, weights: [1, weight] }),
      },
    });
    const statements: number[] = [];
    database.setAuthorizer((action) => {
      statements.push(action);
      return constants.SQLITE_OK;
    });

    // Act
    const call = retriever.retrieve('cache');

    // Assert
    await assert.rejects(call, {
      name: 'RangeError',
      message: `Each weight of the hits of a SqliteMatch is a finite number of 0 or more, not ${weight}`,
    });
    // A length, not deepEqual: deepEqual would narrow statements to never[].
    assert.equal(statements.length, 0);
  }),
);

test('a host SqliteMatch whose hits give more weights than the index has columns rejects with the SQLite error of retrieval_bm25', async () => {
  // Arrange
  using database = open(':memory:', { allowExtension: true });
  const retriever = new SqliteBM25Retriever({
    matching: weighted(fielded(database), [1, 1, 1]),
  });

  // Act
  const call = retriever.retrieve('cache');

  // Assert
  await assert.rejects(call, {
    code: 'ERR_SQLITE_ERROR',
    message:
      'retrieval_bm25 takes a weight for each column of the index, at most 2, not 3',
  });
});

test('under a chain, the collapse of a head states the null policy of each level', async () => {
  // Arrange: x1 and y1 have no product, so each is its own group.
  using database = sources([
    { id: 'x1', source: 'X', text: 'rotate rotate the key' },
    { id: 'y1', source: 'Y', text: 'rotate the signing key' },
    ...filler,
  ]);
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
    grouping: new FieldCollapse({
      field: 'metadata.product',
      nullPolicy: 'expand',
      over: new FieldCollapse({ field: 'source' }),
    }),
  });

  // Act
  const heads = (await retriever.retrieve('rotate')).passages;

  // Assert
  const cell = (source: string) => ({
    field: 'metadata.product',
    nullPolicy: 'expand',
    values: [null],
    over: { field: 'source', nullPolicy: 'collapse', values: [source] },
  });
  assert.deepEqual(
    heads.map(({ passage, collapse }) => [passage.id, collapse]),
    [
      ['x1', cell('X')],
      ['y1', cell('Y')],
    ],
  );
});

test('the grouping SQL of a keyword search states its scale, additive, which a group score of the host reads', async () => {
  // Arrange
  using database = sources([
    { id: 'a1', source: 'A', text: 'rotate the key' },
    ...filler,
  ]);
  const scales: string[] = [];
  const recordsScale: GroupScore<ScoreScale> = {
    aggregate: (score, sql) => {
      scales.push(sql.scale);
      return sql.sql`max(${score})`;
    },
  };
  const retriever = new SqliteBM25Retriever({
    matching: new OrMatch(indexOf(database)),
    grouping: new FieldCollapse({
      field: 'source',
      groupScore: recordsScale,
    }),
  });

  // Act
  const heads = (await retriever.retrieve('rotate')).passages;

  // Assert
  assert.deepEqual(ids(heads), ['a1']);
  assert.deepEqual(scales, ['additive']);
});
