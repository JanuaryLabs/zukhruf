import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';
import { SqlServer } from '@testrig/sqlserver';
import { MockEmbeddingModelV4 } from 'ai/test';

import { MssqlDataSource } from '@zukhruf/sql/mssql';
import { DimensionMismatchError } from '@zukhruf/vectors';

import {
  FieldCollapse,
  type GroupScore,
  type Grouping,
  InnerHits,
  type Metadata,
  ModelMismatchError,
  type QueryType,
  type ScoreScale,
  type StoredPassage,
} from '../index.ts';
import {
  ExactSearch,
  SqlServerEmbeddingRetriever,
  SqlServerPassageStore,
  SqlServerPassageVectors,
} from '../sqlserver.ts';
import {
  v00,
  v05,
  v06,
  v08,
  v10,
  vm05,
  vm06,
  vm08,
} from '../testing/cosines.ts';
import { embeddingModel } from '../testing/embedding-model.ts';
import { ids } from '../testing/ids.ts';
import { members } from '../testing/members.ts';
import { RecordingMetadata } from '../testing/recording-metadata.ts';
import { strings } from '../testing/strings.ts';

type Row = {
  readonly id: string;
  readonly source?: string;
  readonly seq?: number;
  readonly vector: readonly number[];
  readonly model?: string;
  readonly product?: string | null;
  readonly year?: number | null;
  readonly draft?: boolean | null;
};

const server = () =>
  new SqlServer({
    environment: process.env,
  });

// SQL Server 2025 crashes at start about once in 41 starts when an arm64
// engine emulates amd64 (#5469), so a test that runs it runs only where the
// engine runs amd64 natively, as on CI.
const emulation = await SqlServer.emulation({ environment: process.env });

// The passage contract as elt's Vectorizer writes it: the passages with the
// metadata columns of their source row, and the passage vectors with the
// model identity of each vector. The ids compare in binary; the model and
// the other text columns keep the case-insensitive collation of the server.
// A SQL Server vector column has its dimensions in its type, so a table
// holds vectors of one number of dimensions. A vector of the test is not of
// length 1: the cosine does not depend on the length, and its values stay
// exact in float32, so each score is exact.
//
// With `ids: 'server'`, the id columns keep the case-insensitive collation
// of the server, as a contract that does not name a collation has them. They
// then have no key: a key in that collation refuses ids that differ only in
// case (error 2627).
async function contract(
  source: MssqlDataSource,
  rows: readonly Row[],
  {
    schema = 'dbo',
    dimensions = 4,
    ids = 'binary',
  }: { schema?: string; dimensions?: number; ids?: 'binary' | 'server' } = {},
): Promise<void> {
  const [passagesId, vectorsId] =
    ids === 'binary'
      ? [
          'NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY',
          `NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY REFERENCES [${schema}].docs_passages (id)`,
        ]
      : ['NVARCHAR(450) NOT NULL', 'NVARCHAR(450) NOT NULL'];
  await source.query(
    `
    CREATE TABLE [${schema}].docs_passages (id ${passagesId}, source NVARCHAR(400) NOT NULL, seq INT NOT NULL, start INT NOT NULL, [end] INT NOT NULL, text NVARCHAR(MAX) NOT NULL, product NVARCHAR(100), year INT, draft BIT);
    CREATE TABLE [${schema}].docs_passage_vectors (id ${vectorsId}, vector VECTOR(${dimensions}) NOT NULL, model NVARCHAR(400) NOT NULL);
  `,
    {},
  );
  for (const row of rows) {
    const seq = row.seq ?? 0;
    await source.query(
      `INSERT INTO [${schema}].docs_passages VALUES (@id, @source, @seq, @start, @end, @text, @product, @year, @draft)`,
      {
        id: row.id,
        source: row.source ?? `doc-${row.id}`,
        seq,
        start: seq * 10,
        end: seq * 10 + 10,
        text: `text of ${row.id}`,
        product: row.product ?? null,
        year: row.year ?? null,
        draft: row.draft ?? null,
      },
    );
    await source.query(
      `INSERT INTO [${schema}].docs_passage_vectors VALUES (@id, CAST(@vector AS VECTOR(${dimensions})), @model)`,
      {
        id: row.id,
        vector: JSON.stringify(row.vector),
        model: row.model ?? 'test/mini (4 dimensions)',
      },
    );
  }
}

test(
  'the passages come best first, each with 1 - VECTOR_DISTANCE as its score, and a tie goes to the smaller id in binary order',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    // `B` sorts before `a` in binary order, as SQLite and JavaScript sort ids,
    // and after it in the case-insensitive collation of the server.
    await contract(source, [
      { id: 'd', vector: [-1, 0, 0, 0] },
      { id: 'c', vector: [0, 1, 0, 0] },
      { id: 'a', vector: [2, 2, 2, 2] },
      { id: 'B', vector: [1, 1, 1, 1] },
      { id: 'top', vector: [3, 0, 0, 0] },
      { id: 'e', vector: [-1, 1, 1, 1] },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    });

    // Act
    const results = (await retriever.retrieve('rotate a key')).passages;
    // The cut of topK 2 goes through the tie of B and a.
    const cut = (await retriever.retrieve('rotate a key', { topK: 2 }))
      .passages;

    // Assert
    assert.deepEqual(
      results.map(({ passage, score }) => [passage.id, score]),
      [
        ['top', 1],
        ['B', 0.5],
        ['a', 0.5],
        ['c', 0],
        ['e', -0.5],
        ['d', -1],
      ],
    );
    assert.deepEqual(ids(cut), ['top', 'B']);
    assert.deepEqual(results[0], {
      passage: {
        id: 'top',
        text: 'text of top',
        source: 'doc-top',
        seq: 0,
        start: 0,
        end: 10,
        metadata: { product: null, year: null, draft: null },
      },
      score: 1,
    });
  },
);

test(
  'when the id columns are case-insensitive, ids that differ only in case stay two passages, each with its own vector, and a tie still goes to the smaller id in binary order',
  { skip: emulation },
  async () => {
    // Arrange: `a` and `A` are one id in the collation of the columns, and `B`
    // sorts after `a` in it.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(
      source,
      [
        { id: 'a', vector: [1, 1, 1, 1] },
        { id: 'A', vector: [1, 0, 0, 0] },
        { id: 'B', vector: [2, 2, 2, 2] },
      ],
      { ids: 'server' },
    );
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });

    // Act
    const results = (await retriever.retrieve('q')).passages;
    // The cut of topK 2 goes through the tie of B and a.
    const cut = (await retriever.retrieve('q', { topK: 2 })).passages;
    const [many] = (await retriever.retrieveMany(['q'], { topK: 2 })).map(
      ({ passages }) => passages,
    );

    // Assert
    assert.deepEqual(
      results.map(({ passage, score }) => [passage.id, passage.text, score]),
      [
        ['A', 'text of A', 1],
        ['B', 'text of B', 0.5],
        ['a', 'text of a', 0.5],
      ],
    );
    assert.deepEqual(ids(cut), ['A', 'B']);
    assert.deepEqual(many, cut);
  },
);

test(
  'a call gives 10 passages when it gives no topK, and topK passages when it gives one',
  { skip: emulation },
  async () => {
    // Arrange: passage i is less like the query as i grows.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(
      source,
      Array.from({ length: 12 }, (_, i) => ({
        id: `p${String(i).padStart(2, '0')}`,
        vector: [12 - i, i, 0, 0],
      })),
    );
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });

    // Act
    const byDefault = (await retriever.retrieve('q')).passages;
    const three = (await retriever.retrieve('q', { topK: 3 })).passages;
    const none = (await retriever.retrieve('q', { topK: 0 })).passages;

    // Assert
    assert.deepEqual(
      ids(byDefault),
      Array.from({ length: 10 }, (_, i) => `p${String(i).padStart(2, '0')}`),
    );
    assert.deepEqual(ids(three), ['p00', 'p01', 'p02']);
    assert.deepEqual(none, []);
  },
);

test(
  'a query model of another provider or model id fails with ModelMismatchError before any model call',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'a', vector: [1, 0, 0, 0] }]);
    const otherModel = embeddingModel(
      { q: [1, 0, 0, 0] },
      { provider: 'test', modelId: 'large' },
    );
    const otherProvider = embeddingModel(
      { q: [1, 0, 0, 0] },
      { provider: 'other', modelId: 'mini' },
    );
    const retriever = (query: MockEmbeddingModelV4 | string) =>
      new SqlServerEmbeddingRetriever({
        search: new ExactSearch(
          new SqlServerPassageVectors({
            store: new SqlServerPassageStore({
              queryable: source,
              passages: 'docs_passages',
              metadata: (columns) => columns,
            }),
            table: 'docs_passage_vectors',
          }),
        ),
        model: query,
      });

    // Act
    const byModel = retriever(otherModel).retrieve('q');
    const byProvider = retriever(otherProvider).retrieveMany(['q']);
    // A string model id is `provider/model`, as elt names it; the call fails before the gateway.
    const byString = retriever('test/large').retrieve('q');

    // Assert
    // Each rejection is handled from the start: a call that fails while
    // another is awaited would be an unhandled rejection.
    await Promise.all([
      assert.rejects(byModel, (error) => {
        assert.ok(error instanceof ModelMismatchError);
        assert.deepEqual(error.stored, { provider: 'test', modelId: 'mini' });
        assert.deepEqual(error.query, { provider: 'test', modelId: 'large' });
        assert.equal(
          error.message,
          'The query model test/large is not the model of the stored vectors, test/mini',
        );
        return true;
      }),
      assert.rejects(byProvider, (error) => {
        assert.ok(error instanceof ModelMismatchError);
        assert.deepEqual(error.query, { provider: 'other', modelId: 'mini' });
        return true;
      }),
      assert.rejects(byString, (error) => {
        assert.ok(error instanceof ModelMismatchError);
        assert.deepEqual(error.query, { provider: 'test', modelId: 'large' });
        return true;
      }),
    ]);
    assert.equal(otherModel.doEmbedCalls.length, 0);
    assert.equal(otherProvider.doEmbedCalls.length, 0);
  },
);

test(
  'with two stored identities, ModelMismatchError names the first in the binary order of its text',
  { skip: emulation },
  async () => {
    // Arrange: `test/Mini` sorts before `test/large` in binary order, and after
    // it in the case-insensitive collation of the server.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'a', vector: [1, 0, 0, 0], model: 'test/large (4 dimensions)' },
      { id: 'b', vector: [1, 0, 0, 0], model: 'test/Mini (4 dimensions)' },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel(
        { q: [1, 0, 0, 0] },
        { provider: 'other', modelId: 'mini' },
      ),
    });

    // Act
    const result = retriever.retrieve('q');

    // Assert
    await assert.rejects(result, (error) => {
      assert.ok(error instanceof ModelMismatchError);
      assert.deepEqual(error.stored, { provider: 'test', modelId: 'Mini' });
      return true;
    });
  },
);

test(
  'a query vector of other dimensions fails with DimensionMismatchError after the model call, and sends no search',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'a', vector: [1, 0, 0, 0] }]);
    const query = embeddingModel({ q: [1, 0] });
    const sent: string[] = [];
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: {
              query: (sql, parameters) => {
                sent.push(sql);
                return source.query(sql, parameters);
              },
            },
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: query,
    });

    // Act
    const result = retriever.retrieve('q');

    // Assert
    await assert.rejects(result, (error) => {
      assert.ok(error instanceof DimensionMismatchError);
      assert.equal(error.expected, 4);
      assert.equal(error.actual, 2);
      return true;
    });
    assert.equal(query.doEmbedCalls.length, 1);
    assert.deepEqual(
      sent.filter((sql) => sql.includes('VECTOR_DISTANCE')),
      [],
    );
  },
);

test(
  'a query compares only with the vectors of its own model identity, in binary, when the table holds others',
  { skip: emulation },
  async () => {
    // Arrange: elt is in the middle of a refresh to another model of the same
    // dimensions, and a third identity differs from the query's only in case,
    // which the case-insensitive collation of the server would call equal.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'other', vector: [1, 0, 0, 0], model: 'test/large (4 dimensions)' },
      { id: 'upper', vector: [1, 0, 0, 0], model: 'TEST/MINI (4 dimensions)' },
      { id: 'far', vector: [0, 1, 0, 0] },
      { id: 'near', vector: [1, 1, 0, 0] },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });

    // Act
    const results = (await retriever.retrieve('q')).passages;

    // Assert
    assert.deepEqual(ids(results), ['near', 'far']);
  },
);

test(
  'a stored model that is not a model identity, and a string model id without a provider, fail the call before any model call',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'a', vector: [1, 0, 0, 0], model: 'text-embedding-3-small' },
    ]);
    const query = embeddingModel({ q: [1, 0, 0, 0] });
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: query,
    });

    // Act
    const result = retriever.retrieve('q');
    const withoutProvider = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: 'mini',
    }).retrieve('q');

    // Assert
    // Each rejection is handled from the start: a call that fails while
    // another is awaited would be an unhandled rejection.
    await Promise.all([
      assert.rejects(result, {
        name: 'TypeError',
        message:
          'The stored model "text-embedding-3-small" is not a model identity of the form "provider/model (n dimensions)"',
      }),
      assert.rejects(withoutProvider, {
        name: 'TypeError',
        message:
          'The model id "mini" names no provider: write "provider/model"',
      }),
    ]);
    assert.equal(query.doEmbedCalls.length, 0);
  },
);

test(
  'an empty vector table gives no passages and makes no model call',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, []);
    const query = embeddingModel({ q: [1, 0, 0, 0] });
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: query,
    });

    // Act
    const one = (await retriever.retrieve('q')).passages;
    const many = (await retriever.retrieveMany(['q', 'q'])).map(
      ({ passages }) => passages,
    );

    // Assert
    assert.deepEqual(one, []);
    assert.deepEqual(many, [[], []]);
    assert.equal(query.doEmbedCalls.length, 0);
  },
);

test(
  'retrieveMany of no queries gives no lists',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'x', vector: [1, 0, 0, 0] }]);
    const query = embeddingModel({});
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: query,
    });

    // Act
    const lists = (await retriever.retrieveMany([])).map(
      ({ passages }) => passages,
    );

    // Assert
    assert.deepEqual(lists, []);
    assert.equal(query.doEmbedCalls.length, 0);
  },
);

test(
  'includeVectors gives the stored vector of each passage, and no call gives it otherwise',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'a', vector: [3, 0, 0, 0] },
      { id: 'b', vector: [0.5, -0.25, 1, 2] },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });

    // Act
    const withVectors = (
      await retriever.retrieve('q', { includeVectors: true })
    ).passages;
    const without = (await retriever.retrieve('q')).passages;
    const [many] = (
      await retriever.retrieveMany(['q'], {
        includeVectors: true,
      })
    ).map(({ passages }) => passages);

    // Assert
    assert.deepEqual(
      withVectors.map(({ vector }) => vector),
      [
        [3, 0, 0, 0],
        [0.5, -0.25, 1, 2],
      ],
    );
    assert.deepEqual(many, withVectors);
    assert.ok(without.every((result) => !('vector' in result)));
  },
);

test(
  'retrieveMany embeds the queries in one model call, searches them in one SQL statement and gives one list for each query, in the order of the queries',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'x', vector: [1, 0, 0, 0] },
      { id: 'y', vector: [0, 1, 0, 0] },
      { id: 'z', vector: [0, 0, 1, 0] },
    ]);
    const query = embeddingModel({
      'toward y': [0, 2, 1, 0],
      'toward x': [2, 0, 1, 0],
      'toward z': [0, 0, 1, 0],
    });
    const sent: string[] = [];
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: {
              query: (sql, parameters) => {
                sent.push(sql);
                return source.query(sql, parameters);
              },
            },
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: query,
    });

    // Act
    const lists = (
      await retriever.retrieveMany(['toward y', 'toward x', 'toward z'], {
        topK: 2,
      })
    ).map(({ passages }) => passages);
    const searches = sent.filter((sql) =>
      sql.includes('VECTOR_DISTANCE'),
    ).length;
    const one = (await retriever.retrieve('toward x', { topK: 2 })).passages;

    // Assert
    assert.deepEqual(lists.map(ids), [
      ['y', 'z'],
      ['x', 'z'],
      ['z', 'x'],
    ]);
    assert.deepEqual(lists[1], one);
    assert.equal(searches, 1);
    assert.deepEqual(
      query.doEmbedCalls.map(({ values }) => values),
      [['toward y', 'toward x', 'toward z'], ['toward x']],
    );
  },
);

test(
  'the texts of customEmbeddings are embedded in place of query, and two texts search with the mean of their vectors, in retrieve and in each query of retrieveMany',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'x', vector: [1, 0, 0, 0] },
      { id: 'xy', vector: [1, 1, 0, 0] },
      { id: 'y', vector: [0, 1, 0, 0] },
    ]);
    const query = embeddingModel({
      'toward x': [2, 0, 0, 0],
      'toward y': [0, 2, 0, 0],
    });
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: query,
    });

    // Act: the model knows no vector for the query of a bundle.
    const both = {
      query: 'how do I rotate a key?',
      customEmbeddings: ['toward x', 'toward y'],
    } as const;
    const one = (await retriever.retrieve(both)).passages;
    const lists = (
      await retriever.retrieveMany([
        both,
        { query: 'how do I rotate a key?', customEmbeddings: ['toward y'] },
        'toward x',
      ])
    ).map(({ passages }) => passages);

    // Assert: the mean [1, 1, 0, 0] is xy itself; x and y tie at 1 / sqrt(2).
    assert.deepEqual(ids(one), ['xy', 'x', 'y']);
    assert.deepEqual(lists.map(ids), [
      ['xy', 'x', 'y'],
      ['y', 'xy', 'x'],
      ['x', 'xy', 'y'],
    ]);
    assert.deepEqual(
      query.doEmbedCalls.map(({ values }) => values),
      [
        ['toward x', 'toward y'],
        ['toward x', 'toward y', 'toward y', 'toward x'],
      ],
    );
  },
);

test(
  'a batch of more queries than SQL Server takes parameters searches in one statement',
  { skip: emulation },
  async () => {
    // Arrange: SQL Server refuses a statement of more than 2,100 parameters.
    // Query i points from x toward y as i grows, so each query has its own
    // scores, and a query that got the vector of another would show.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'x', vector: [1, 0, 0, 0] },
      { id: 'y', vector: [0, 1, 0, 0] },
    ]);
    const count = 2200;
    const vectorOf = (i: number) => [count - i, i + 1, 0, 0];
    const queries = Array.from({ length: count }, (_, i) => `q${i}`);
    const sent: string[] = [];
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: {
              query: (sql, parameters) => {
                sent.push(sql);
                return source.query(sql, parameters);
              },
            },
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel(
        Object.fromEntries(queries.map((text, i) => [text, vectorOf(i)])),
      ),
    });

    // Act
    const lists = (await retriever.retrieveMany(queries, { topK: 2 })).map(
      ({ passages }) => passages,
    );

    // Assert
    // The cosine of query i to x and to y. float32 keeps them to about 1e-7,
    // and two neighbouring queries differ by more than 1e-4 in one of them.
    const expected = (i: number) => {
      const [toX = 0, toY = 0] = vectorOf(i);
      const length = Math.hypot(toX, toY);
      const scores: [string, number][] = [
        ['x', toX / length],
        ['y', toY / length],
      ];
      return scores.toSorted(([, a], [, b]) => b - a);
    };
    const wrong = lists.flatMap((list, i) => {
      const want = expected(i);
      const right =
        list.length === want.length &&
        list.every(
          ({ passage, score }, rank) =>
            passage.id === want[rank]?.[0] &&
            Math.abs(score - want[rank][1]) < 1e-5,
        );
      return right ? [] : [i];
    });
    assert.equal(lists.length, count);
    assert.deepEqual(wrong, []);
    assert.equal(
      sent.filter((sql) => sql.includes('VECTOR_DISTANCE')).length,
      1,
    );
  },
);

test(
  'an aborted call rejects with the reason of its signal, before the model call and after it',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'x', vector: [1, 0, 0, 0] }]);
    const before = embeddingModel({ q: [1, 0, 0, 0] });
    const controller = new AbortController();
    // A model that ignores the signal and answers after the abort.
    const during = new MockEmbeddingModelV4({
      provider: 'test',
      modelId: 'mini',
      doEmbed: async () => {
        controller.abort(new Error('the user left'));
        return { embeddings: [[1, 0, 0, 0]], warnings: [] };
      },
    });
    const retriever = (query: MockEmbeddingModelV4) =>
      new SqlServerEmbeddingRetriever({
        search: new ExactSearch(
          new SqlServerPassageVectors({
            store: new SqlServerPassageStore({
              queryable: source,
              passages: 'docs_passages',
              metadata: (columns) => columns,
            }),
            table: 'docs_passage_vectors',
          }),
        ),
        model: query,
      });
    const reason = new Error('cancelled');

    // Act
    const early = retriever(before).retrieve('q', {
      signal: AbortSignal.abort(reason),
    });
    const late = retriever(during).retrieve('q', {
      signal: controller.signal,
    });

    // Assert
    // Each rejection is handled from the start: a call that fails while
    // another is awaited would be an unhandled rejection.
    await Promise.all([
      assert.rejects(early, (error) => error === reason),
      assert.rejects(late, (error) => error === controller.signal.reason),
    ]);
    assert.equal(before.doEmbedCalls.length, 0);
    assert.equal(during.doEmbedCalls[0]?.abortSignal, controller.signal);
  },
);

test(
  'each filter operator selects the passages it names, on passage fields and on metadata columns, with NULL compared as a value',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      {
        id: 'a',
        source: 'guide',
        seq: 0,
        vector: [1, 0, 0, 0],
        product: 'vault',
        year: 2024,
      },
      {
        id: 'b',
        source: 'guide',
        seq: 1,
        vector: [1, 0, 0, 0],
        product: 'vault',
        year: 2025,
      },
      {
        id: 'c',
        source: 'notes',
        seq: 2,
        vector: [1, 0, 0, 0],
        product: 'boundary',
        year: 2026,
      },
      {
        id: 'd',
        source: 'notes',
        seq: 3,
        vector: [1, 0, 0, 0],
        product: null,
        year: null,
      },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });
    const filtered = async (filter: Parameters<typeof retriever.retrieve>[1]) =>
      ids((await retriever.retrieve('q', filter)).passages).toSorted();

    // Act
    const results = {
      equal: await filtered({
        filter: { field: 'metadata.product', operator: '==', value: 'vault' },
      }),
      equalNull: await filtered({
        filter: { field: 'metadata.product', operator: '==', value: null },
      }),
      notEqual: await filtered({
        filter: { field: 'metadata.product', operator: '!=', value: 'vault' },
      }),
      greater: await filtered({
        filter: { field: 'metadata.year', operator: '>', value: 2025 },
      }),
      greaterOrEqual: await filtered({
        filter: { field: 'metadata.year', operator: '>=', value: 2025 },
      }),
      less: await filtered({
        filter: { field: 'seq', operator: '<', value: 1 },
      }),
      lessOrEqual: await filtered({
        filter: { field: 'seq', operator: '<=', value: 1 },
      }),
      in: await filtered({
        filter: { field: 'source', operator: 'in', value: ['notes', 'other'] },
      }),
      inEmpty: await filtered({
        filter: { field: 'source', operator: 'in', value: [] },
      }),
      notIn: await filtered({
        filter: {
          field: 'metadata.product',
          operator: 'not in',
          value: ['vault'],
        },
      }),
      notInEmpty: await filtered({
        filter: { field: 'metadata.product', operator: 'not in', value: [] },
      }),
      start: await filtered({
        filter: { field: 'start', operator: '==', value: 20 },
      }),
      end: await filtered({
        filter: { field: 'end', operator: '==', value: 20 },
      }),
      bigint: await filtered({
        filter: { field: 'metadata.year', operator: '==', value: 2026n },
      }),
    };

    // Assert
    assert.deepEqual(results, {
      equal: ['a', 'b'],
      equalNull: ['d'],
      notEqual: ['c', 'd'],
      greater: ['c'],
      greaterOrEqual: ['b', 'c'],
      less: ['a'],
      lessOrEqual: ['a', 'b'],
      in: ['c', 'd'],
      inEmpty: [],
      notIn: ['c', 'd'],
      notInEmpty: ['a', 'b', 'c', 'd'],
      start: ['c'],
      end: ['b'],
      bigint: ['c'],
    });
  },
);

test(
  'the filter selects the passages before the cut of topK, so the passages it selects come even when more than topK others rank above them',
  { skip: emulation },
  async () => {
    // Arrange: 12 passages of another product rank above the 2 of the filter.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `other${String(i).padStart(2, '0')}`,
        vector: [1, 0, 0, 0],
        product: 'consul',
      })),
      { id: 'v1', vector: [1, 1, 0, 0], product: 'vault' },
      { id: 'v2', vector: [0, 1, 0, 0], product: 'vault' },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });
    const filter = {
      field: 'metadata.product',
      operator: '==',
      value: 'vault',
    } as const;

    // Act
    const byDefault = (await retriever.retrieve('q', { filter })).passages;
    const one = (await retriever.retrieve('q', { filter, topK: 1 })).passages;
    const [many] = (
      await retriever.retrieveMany(['q'], { filter, topK: 2 })
    ).map(({ passages }) => passages);

    // Assert
    assert.deepEqual(ids(byDefault), ['v1', 'v2']);
    assert.deepEqual(ids(one), ['v1']);
    assert.deepEqual(many, byDefault);
  },
);

test(
  'AND, OR and NOT nest, NOT negates all its conditions, and a boolean value compares with a BIT column',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      {
        id: 'a',
        vector: [1, 0, 0, 0],
        product: 'vault',
        year: 2024,
        draft: true,
      },
      {
        id: 'b',
        vector: [1, 0, 0, 0],
        product: 'vault',
        year: 2026,
        draft: false,
      },
      { id: 'c', vector: [1, 0, 0, 0], product: 'boundary', year: 2026 },
      {
        id: 'd',
        vector: [1, 0, 0, 0],
        product: 'consul',
        year: 1,
        draft: true,
      },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });
    const filtered = async (filter: Parameters<typeof retriever.retrieve>[1]) =>
      ids((await retriever.retrieve('q', filter)).passages).toSorted();

    // Act
    const results = {
      // vault and (2024 or boundary): only a.
      and: await filtered({
        filter: {
          operator: 'AND',
          conditions: [
            { field: 'metadata.product', operator: '==', value: 'vault' },
            {
              operator: 'OR',
              conditions: [
                { field: 'metadata.year', operator: '==', value: 2024 },
                {
                  field: 'metadata.product',
                  operator: '==',
                  value: 'boundary',
                },
              ],
            },
          ],
        },
      }),
      // not (vault and 2026): every passage but b.
      not: await filtered({
        filter: {
          operator: 'NOT',
          conditions: [
            { field: 'metadata.product', operator: '==', value: 'vault' },
            { field: 'metadata.year', operator: '==', value: 2026 },
          ],
        },
      }),
      or: await filtered({
        filter: {
          operator: 'OR',
          conditions: [
            { field: 'metadata.product', operator: '==', value: 'consul' },
            { field: 'metadata.year', operator: '<', value: 2025 },
          ],
        },
      }),
      true: await filtered({
        filter: { field: 'metadata.draft', operator: '==', value: true },
      }),
      notFalse: await filtered({
        filter: { field: 'metadata.draft', operator: '!=', value: false },
      }),
      emptyAnd: await filtered({ filter: { operator: 'AND', conditions: [] } }),
      emptyOr: await filtered({ filter: { operator: 'OR', conditions: [] } }),
      notEmptyAnd: await filtered({
        filter: {
          operator: 'NOT',
          conditions: [{ operator: 'AND', conditions: [] }],
        },
      }),
    };

    // Assert
    assert.deepEqual(results, {
      and: ['a'],
      not: ['a', 'c', 'd'],
      or: ['a', 'd'],
      true: ['a', 'd'],
      notFalse: ['a', 'c', 'd'],
      emptyAnd: ['a', 'b', 'c', 'd'],
      emptyOr: [],
      notEmptyAnd: [],
    });
  },
);

test(
  'SQL in a filter field stays one column name, and SQL in a filter value stays a value',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'a', vector: [1, 0, 0, 0], product: 'vault' },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });

    // Act
    const byValue = (
      await retriever.retrieve('q', {
        filter: {
          field: 'metadata.product',
          operator: '==',
          value: "none' OR 1 = 1 OR product = '",
        },
      })
    ).passages;
    const bySetValue = (
      await retriever.retrieve('q', {
        filter: {
          field: 'metadata.product',
          operator: 'in',
          value: ["x') OR 1 = 1 --"],
        },
      })
    ).passages;
    const byField = retriever.retrieve('q', {
      filter: {
        field: 'metadata.product] IS NOT NULL OR [1',
        operator: '==',
        value: 'none',
      },
    });

    // Assert
    // The engine looks for one column with the whole field as its name.
    await assert.rejects(byField, {
      number: 207,
      message: "Invalid column name 'product] IS NOT NULL OR [1'.",
    });
    assert.deepEqual(byValue, []);
    assert.deepEqual(bySetValue, []);
  },
);

test(
  'a filter field that is not a passage field or a metadata column, a value SQL cannot hold and an in filter without a list fail the call',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'a', vector: [1, 0, 0, 0] }]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0, 0, 0] }),
    });

    // Act
    // A caller without the types of the package can pass any field and value,
    // where the types refuse it.
    const byField = retriever.retrieve('q', {
      // @ts-expect-error text is not a filter field
      filter: { field: 'text', operator: '==', value: 'x' },
    });
    const byObject = retriever.retrieve('q', {
      // @ts-expect-error a filter value is not an object
      filter: { field: 'source', operator: '==', value: { id: 'x' } },
    });
    const byValue = retriever.retrieve('q', {
      // @ts-expect-error an in filter takes a list
      filter: { field: 'source', operator: 'not in', value: 'doc-a' },
    });

    // Assert
    // Each rejection is handled from the start: a call that fails while
    // another is awaited would be an unhandled rejection.
    await Promise.all([
      assert.rejects(byField, {
        name: 'TypeError',
        message:
          'The filter field "text" is not source, seq, start, end or metadata.<column>',
      }),
      assert.rejects(byObject, {
        name: 'TypeError',
        message:
          'A filter value is a string, a number, a bigint, a boolean or null, not [object Object]',
      }),
      assert.rejects(byValue, {
        name: 'TypeError',
        message:
          'The value of an "not in" filter on source is an array, not "doc-a"',
      }),
    ]);
  },
);

test(
  'a metadata column keeps its name and value even when it has the name of a cell that the search adds',
  { skip: emulation },
  async () => {
    // Arrange: names that need quoting, and metadata columns with the names of
    // the cells beside the passage in the search.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await source.query(
      `
    CREATE TABLE [docs ]]passages]]] (id NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY, source NVARCHAR(400), seq INT, start INT, [end] INT, text NVARCHAR(MAX), distance NVARCHAR(10), vector NVARCHAR(10), passage NVARCHAR(10), query NVARCHAR(10));
    CREATE TABLE [docs vectors] (id NVARCHAR(450) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY, vector VECTOR(2) NOT NULL, model NVARCHAR(400) NOT NULL);
    INSERT INTO [docs ]]passages]]] VALUES (N'a', N's', 0, 0, 4, N'text', N'far', N'none', N'whole', N'who');
    INSERT INTO [docs vectors] VALUES (N'a', CAST(N'[1,0]' AS VECTOR(2)), N'test/mini (2 dimensions)');
  `,
      {},
    );
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs ]passages]',
            metadata: (columns) => columns,
          }),
          table: 'docs vectors',
        }),
      ),
      model: embeddingModel({ q: [1, 0] }),
    });

    // Act
    const [result] = (
      await retriever.retrieve('q', {
        filter: { field: 'metadata.distance', operator: '==', value: 'far' },
      })
    ).passages;

    // Assert
    assert.deepEqual(result?.passage.metadata, {
      distance: 'far',
      vector: 'none',
      passage: 'whole',
      query: 'who',
    });
    assert.equal(result.score, 1);
  },
);

test(
  'a store with a schema searches the passages and the passage vectors of that schema, and a store without one finds them through the default schema of the user',
  { skip: emulation },
  async () => {
    // Arrange: the same contract in dbo, the default schema of the user, and
    // in a second schema, each with passages and vectors of its own.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'dbo-a', vector: [1, 0, 0, 0] }]);
    // CREATE SCHEMA is the only statement of its batch.
    await source.query('CREATE SCHEMA rag', {});
    await contract(source, [{ id: 'rag-a', vector: [2, 0, 0, 0] }], {
      schema: 'rag',
    });
    const retriever = (store: SqlServerPassageStore) =>
      new SqlServerEmbeddingRetriever({
        search: new ExactSearch(
          new SqlServerPassageVectors({
            store: store,
            table: 'docs_passage_vectors',
          }),
        ),
        model: embeddingModel({ q: [1, 0, 0, 0] }),
      });

    // Act
    const fromSchema = (
      await retriever(
        new SqlServerPassageStore({
          queryable: source,
          schema: 'rag',
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
      ).retrieve('q')
    ).passages;
    const fromDefault = (
      await retriever(
        new SqlServerPassageStore({
          queryable: source,
          passages: 'docs_passages',
          metadata: (columns) => columns,
        }),
      ).retrieve('q')
    ).passages;

    // Assert
    assert.deepEqual(fromSchema, [
      {
        passage: {
          id: 'rag-a',
          text: 'text of rag-a',
          source: 'doc-rag-a',
          seq: 0,
          start: 0,
          end: 10,
          metadata: { product: null, year: null, draft: null },
        },
        score: 1,
      },
    ]);
    assert.deepEqual(ids(fromDefault), ['dbo-a']);
  },
);

test(
  'two stores on two databases, alive at once, each search the passages of their own session',
  { skip: emulation },
  async () => {
    // Arrange: both stores exist before either retriever, and their rows differ.
    await using first = await server().database();
    await using second = await server().database();
    await using firstSource = new MssqlDataSource(first.config);
    await using secondSource = new MssqlDataSource(second.config);
    await contract(firstSource, [{ id: 'first-a', vector: [1, 0, 0, 0] }]);
    await contract(secondSource, [{ id: 'second-a', vector: [1, 0, 0, 0] }]);
    const firstStore = new SqlServerPassageStore({
      queryable: firstSource,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    });
    const secondStore = new SqlServerPassageStore({
      queryable: secondSource,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    });
    const retriever = (store: SqlServerPassageStore) =>
      new SqlServerEmbeddingRetriever({
        search: new ExactSearch(
          new SqlServerPassageVectors({
            store: store,
            table: 'docs_passage_vectors',
          }),
        ),
        model: embeddingModel({ q: [1, 0, 0, 0] }),
      });
    const fromFirst = retriever(firstStore);
    const fromSecond = retriever(secondStore);

    // Act
    const firstResults = (await fromFirst.retrieve('q')).passages;
    const secondResults = (await fromSecond.retrieve('q')).passages;

    // Assert
    assert.deepEqual(ids(firstResults), ['first-a']);
    assert.deepEqual(ids(secondResults), ['second-a']);
  },
);

// A host's metadata: the year and the draft flag of the source row, a
// number and a boolean (a BIT), and no other column.
const release = ({
  year,
  draft,
}: Metadata): { readonly year: number; readonly draft: boolean } => {
  if (typeof year !== 'number' || typeof draft !== 'boolean') {
    throw new TypeError(
      `A passage has a year and a draft flag, not ${String(year)} and ${String(draft)}`,
    );
  }
  return { year, draft };
};

test(
  'the metadata of each passage is what the metadata of its store reads from the other columns of its row, through get, neighbours, retrieve, retrieveMany and a filter on it',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      {
        id: 'a',
        source: 'guide',
        seq: 0,
        vector: [1, 0, 0, 0],
        year: 2024,
        draft: false,
      },
      {
        id: 'b',
        source: 'guide',
        seq: 1,
        vector: [0, 1, 0, 0],
        product: 'vault',
        year: 2025,
        draft: true,
      },
    ]);
    const metadata = new RecordingMetadata(release);
    const store = new SqlServerPassageStore({
      queryable: source,
      passages: 'docs_passages',
      metadata: metadata.read,
    });
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: store,
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ a: [1, 0, 0, 0], b: [0, 1, 0, 0] }),
    });

    // Act
    const byId = await store.get(['b']);
    const window = await store.neighbours({
      source: 'guide',
      seq: 0,
      windowSize: 1,
    });
    const retrieved = await retriever.retrieve('a', { topK: 1 });
    const many = await retriever.retrieveMany(['a', 'b'], { topK: 1 });
    const filtered = await retriever.retrieve('a', {
      filter: { field: 'metadata.draft', operator: '==', value: true },
    });

    // Assert
    const passages = [
      ...byId.values(),
      ...window,
      ...[retrieved, ...many, filtered].flatMap(({ passages }) =>
        passages.map(({ passage }) => passage),
      ),
    ];
    const a = { year: 2024, draft: false };
    const b = { year: 2025, draft: true };
    assert.deepEqual(
      passages.map(({ id, metadata }) => [id, metadata]),
      [
        ['b', b],
        ['a', a],
        ['b', b],
        ['a', a],
        ['a', a],
        ['b', b],
        ['b', b],
      ],
    );
    assert.ok(passages.every((passage) => metadata.gave(passage.metadata)));
    assert.deepEqual(metadata.columns[0], {
      product: 'vault',
      year: 2025,
      draft: true,
    });
  },
);

test(
  'an error that the metadata of a store throws for a row is the error of each read of that row: get, neighbours, retrieve and retrieveMany reject with it',
  { skip: emulation },
  async () => {
    // Arrange
    const refused = new TypeError('A passage has no draft flag');
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'a', vector: [1, 0, 0, 0], year: 2024, draft: false },
      { id: 'b', vector: [0, 1, 0, 0], year: 2025 },
    ]);
    const store = new SqlServerPassageStore({
      queryable: source,
      passages: 'docs_passages',
      metadata: (columns) => {
        if (columns.draft === null) throw refused;
        return release(columns);
      },
    });
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: store,
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ a: [1, 0, 0, 0], b: [0, 1, 0, 0] }),
    });

    // Act
    const reads = await Promise.allSettled([
      store.get(['b']),
      store.neighbours({ source: 'doc-b', seq: 0, windowSize: 1 }),
      retriever.retrieve('b'),
      retriever.retrieveMany(['a', 'b'], { topK: 1 }),
    ]);
    const read = await store.get(['a']);

    // Assert
    for (const settled of reads) {
      assert.equal(
        settled.status === 'rejected' ? settled.reason : settled.value,
        refused,
      );
    }
    assert.deepEqual(read.get('a')?.metadata, { year: 2024, draft: false });
  },
);

test(
  "retrieve and retrieveMany pass the call's signal to the session, for the stored identities and for the search",
  { skip: emulation },
  async () => {
    // Arrange: the session records the signal of each query.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'x', vector: [1, 0, 0, 0] }]);
    const signals: (AbortSignal | undefined)[] = [];
    const host = source;
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: {
              query: (sql, parameters, options) => {
                signals.push(options?.signal);
                return host.query(sql, parameters);
              },
            },
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model: embeddingModel({ a: [1, 0, 0, 0], b: [0, 1, 0, 0] }),
    });
    const controller = new AbortController();
    const { signal } = controller;

    // Act
    const one = await retriever.retrieve('a', { signal });
    const many = await retriever.retrieveMany(['a', 'b'], { signal });

    // Assert
    assert.deepEqual(ids(one.passages), ['x']);
    assert.deepEqual(
      many.map(({ passages }) => ids(passages)),
      [['x'], ['x']],
    );
    assert.deepEqual(signals, [signal, signal, signal, signal]);
  },
);

void test.each(
  [
    [
      'retrieve',
      async (retriever: SqlServerEmbeddingRetriever) =>
        (await retriever.retrieve('rotate a key')).passages,
    ],
    [
      'retrieveMany',
      async (retriever: SqlServerEmbeddingRetriever) =>
        (await retriever.retrieveMany(['rotate a key']))[0]?.passages,
    ],
  ] as const,
  ([call, act]) =>
    test(
      `${call} with a scoreThreshold keeps the passages whose score is at least the threshold, an equal score too, best first (#5734)`,
      { skip: emulation },
      async () => {
        // Arrange: the scores are 1, 0.5, 0 and -1 for the query.
        await using database = await server().database();
        await using source = new MssqlDataSource(database.config);
        await contract(source, [
          { id: 'a', vector: [3, 0, 0, 0] },
          { id: 'b', vector: [1, 1, 1, 1] },
          { id: 'c', vector: [0, 1, 0, 0] },
          { id: 'd', vector: [-1, 0, 0, 0] },
        ]);
        const retriever = new SqlServerEmbeddingRetriever({
          search: new ExactSearch(
            new SqlServerPassageVectors({
              store: new SqlServerPassageStore({
                queryable: source,
                passages: 'docs_passages',
                metadata: (columns) => columns,
              }),
              table: 'docs_passage_vectors',
            }),
          ),
          model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
          scoreThreshold: 0.5,
        });

        // Act
        const passages = await act(retriever);

        // Assert
        assert.deepEqual(
          passages?.map(({ passage, score }) => [passage.id, score]),
          [
            ['a', 1],
            ['b', 0.5],
          ],
        );
      },
    ),
);

// No engine runs: the check comes before any statement, so these cases run
// where the engine is emulated too.
void test.each(
  [-1, 2.5, Number.NaN, Number.POSITIVE_INFINITY].flatMap((topK) =>
    (['retrieve', 'retrieveMany'] as const).map(
      (method) => [method, topK] as const,
    ),
  ),
  ([method, topK]) =>
    test(`${method} with a topK of ${topK} in the call is a RangeError before any statement reaches the session or the model is called, as Elasticsearch refuses a bad size`, async () => {
      // Arrange: a session that records each statement.
      const statements: string[] = [];
      const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });
      const retriever = new SqlServerEmbeddingRetriever({
        search: new ExactSearch(
          new SqlServerPassageVectors({
            store: new SqlServerPassageStore({
              queryable: {
                query: async (sql) => {
                  statements.push(sql);
                  return [];
                },
              },
              passages: 'docs_passages',
              metadata: (columns) => columns,
            }),
            table: 'docs_passage_vectors',
          }),
        ),
        model,
      });

      // Act
      const call =
        method === 'retrieve'
          ? retriever.retrieve('rotate a key', { topK })
          : retriever.retrieveMany(['rotate a key'], { topK });

      // Assert
      await assert.rejects(call, {
        name: 'RangeError',
        message: `The topK is a whole number of 0 or more, not ${topK}`,
      });
      // A length, not deepEqual: deepEqual would narrow statements to never[].
      assert.equal(statements.length, 0);
      assert.equal(model.doEmbedCalls.length, 0);
    }),
);

const blankQueries: readonly (readonly [QueryType, string])[] = [
  ['', 'The query of a query bundle holds no word: got ""'],
  [' \n\t', 'The query of a query bundle holds no word: got " \\n\\t"'],
  [{ query: '   ' }, 'The query of a query bundle holds no word: got "   "'],
  [
    { query: 'rotate a key', customEmbeddings: ['rotate a key', '  '] },
    'The customEmbeddings of a query bundle hold a text of no word: got ["rotate a key","  "]',
  ],
];

void test.each(
  blankQueries.flatMap(([query, message]) =>
    (['retrieve', 'retrieveMany'] as const).map(
      (method) => [method, query, message] as const,
    ),
  ),
  ([method, query, message]) =>
    test(`${method} of ${JSON.stringify(query)}, a text of no word to embed, is a RangeError before any statement reaches the session or the model is called`, async () => {
      // Arrange: a session that records each statement.
      const statements: string[] = [];
      const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });
      const retriever = new SqlServerEmbeddingRetriever({
        search: new ExactSearch(
          new SqlServerPassageVectors({
            store: new SqlServerPassageStore({
              queryable: {
                query: async (sql) => {
                  statements.push(sql);
                  return [];
                },
              },
              passages: 'docs_passages',
              metadata: (columns) => columns,
            }),
            table: 'docs_passage_vectors',
          }),
        ),
        model,
      });
      // Act: retrieveMany checks each query, not only the first.
      const call =
        method === 'retrieve'
          ? retriever.retrieve(query, { topK: 3 })
          : retriever.retrieveMany(['rotate a key', query], { topK: 3 });

      // Assert
      await assert.rejects(call, { name: 'RangeError', message });
      // A length, not deepEqual: deepEqual would narrow statements to never[].
      assert.equal(statements.length, 0);
      assert.equal(model.doEmbedCalls.length, 0);
    }),
);

test(
  'a topK of 0 in the call gives no passages and makes no call to the embedding model, since no work can reach the call',
  { skip: emulation },
  async () => {
    // Arrange
    const model = embeddingModel({
      'rotate a key': [1, 0, 0, 0],
      b: [0, 1, 0, 0],
    });
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'a', vector: [1, 0, 0, 0] }]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(
        new SqlServerPassageVectors({
          store: new SqlServerPassageStore({
            queryable: source,
            passages: 'docs_passages',
            metadata: (columns) => columns,
          }),
          table: 'docs_passage_vectors',
        }),
      ),
      model,
    });

    // Act
    const result = await retriever.retrieve('rotate a key', { topK: 0 });
    const many = await retriever.retrieveMany(['rotate a key', 'b'], {
      topK: 0,
    });

    // Assert
    assert.deepEqual(result.passages, []);
    assert.deepEqual(
      many.map(({ passages }) => passages),
      [[], []],
    );
    assert.equal(model.doEmbedCalls.length, 0);
  },
);

// The contract with a `tags` column of type json, whose value for each row
// is the JSON in `tags`, and its passage vectors, whose metadata reads the
// tags. The column is platform setup: a store only reads metadata columns,
// and elt stores an array column as a json array.
async function tagged(
  source: MssqlDataSource,
  rows: readonly (Row & { readonly tags: string | null })[],
): Promise<
  SqlServerPassageVectors<{ readonly tags: readonly string[] | null }>
> {
  await contract(source, rows);
  await source.query('ALTER TABLE docs_passages ADD tags json', {});
  for (const row of rows) {
    await source.query('UPDATE docs_passages SET tags = @tags WHERE id = @id', {
      id: row.id,
      tags: row.tags,
    });
  }
  return new SqlServerPassageVectors({
    store: new SqlServerPassageStore({
      queryable: source,
      passages: 'docs_passages',
      metadata: (columns) => ({
        tags: columns['tags'] === null ? null : strings(columns['tags']),
      }),
    }),
    table: 'docs_passage_vectors',
  });
}

// The passage vectors of the contract, whose metadata is read as is.
const vectorsOver = (source: MssqlDataSource) =>
  new SqlServerPassageVectors({
    store: new SqlServerPassageStore({
      queryable: source,
      passages: 'docs_passages',
      metadata: (columns) => columns,
    }),
    table: 'docs_passage_vectors',
  });

test(
  'under ExactSearch, a FieldCollapse on an array-typed field, a json array column, puts a passage in the group of each of its values, and a passage that heads several groups is one head that carries each value with the score of its best passage, so topK counts heads',
  { skip: emulation },
  async () => {
    // Arrange: m heads x and y; n is in x behind m; o heads z.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    const vectors = await tagged(source, [
      { id: 'm', vector: [1, 0, 0, 0], tags: '["x","y"]' },
      { id: 'n', vector: [1, 1, 0, 0], tags: '["x"]' },
      { id: 'o', vector: [0, 1, 0, 0], tags: '["z"]' },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
      grouping: new FieldCollapse({ field: 'metadata.tags' }),
    });

    // Act
    const heads = (await retriever.retrieve('rotate a key')).passages;
    const one = (await retriever.retrieve('rotate a key', { topK: 1 }))
      .passages;

    // Assert
    assert.deepEqual(
      heads.map(({ passage, score, collapse }) => [
        passage.id,
        score,
        collapse,
      ]),
      [
        [
          'm',
          1,
          {
            field: 'metadata.tags',
            nullPolicy: 'collapse',
            values: ['x', 'y'],
          },
        ],
        [
          'o',
          0,
          { field: 'metadata.tags', nullPolicy: 'collapse', values: ['z'] },
        ],
      ],
    );
    assert.deepEqual(heads[0]?.passage.metadata, { tags: ['x', 'y'] });
    assert.deepEqual(ids(one), ['m']);
  },
);

test(
  "under ExactSearch, the passages without a value of a json array column, NULL or an empty array, are one group under the null policy 'collapse', the default, and each its own group under 'expand' (ADR 0025)",
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    const vectors = await tagged(source, [
      { id: 'a', vector: [1, 0, 0, 0], tags: null },
      { id: 'b', vector: [1, 1, 0, 0], tags: '[]' },
      { id: 'c', vector: [0, 1, 0, 0], tags: '["t"]' },
      { id: 'd', vector: [-1, 1, 0, 0], tags: null },
    ]);
    const grouped = (nullPolicy: 'collapse' | 'expand' | undefined) =>
      new SqlServerEmbeddingRetriever({
        search: new ExactSearch(vectors),
        model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
        grouping: new FieldCollapse(
          nullPolicy === undefined
            ? { field: 'metadata.tags' }
            : { field: 'metadata.tags', nullPolicy },
        ),
      });

    // Act
    const byDefault = (await grouped(undefined).retrieve('rotate a key'))
      .passages;
    const collapsed = (await grouped('collapse').retrieve('rotate a key'))
      .passages;
    const expanded = (await grouped('expand').retrieve('rotate a key'))
      .passages;

    // Assert
    assert.deepEqual(
      collapsed.map(({ passage, collapse }) => [
        passage.id,
        collapse.nullPolicy,
        collapse.values,
      ]),
      [
        ['a', 'collapse', [null]],
        ['c', 'collapse', ['t']],
      ],
    );
    assert.deepEqual(byDefault, collapsed);
    assert.deepEqual(
      expanded.map(({ passage, collapse }) => [
        passage.id,
        collapse.nullPolicy,
        collapse.values,
      ]),
      [
        ['a', 'expand', [null]],
        ['b', 'expand', [null]],
        ['c', 'expand', ['t']],
        ['d', 'expand', [null]],
      ],
    );
  },
);

test(
  'under ExactSearch, a group value keeps the JSON type the passage gives the host: an INT column groups by its numbers, and in a json array the number 3 and the text "3" are two groups, as are "x" and "X" under the case-insensitive collation of the server',
  { skip: emulation },
  async () => {
    // Arrange: p and q share the year 2025, r and s have 2024; p holds the
    // number 3, q the text "3", r "x" and s "X".
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'p', vector: [1, 0, 0, 0], year: 2025 },
      { id: 'q', vector: [1, 1, 0, 0], year: 2025 },
      { id: 'r', vector: [0, 1, 0, 0], year: 2024 },
      { id: 's', vector: [-1, 1, 0, 0], year: 2024 },
    ]);
    await source.query('ALTER TABLE docs_passages ADD tags json', {});
    await source.query(
      `UPDATE docs_passages SET tags = CASE id WHEN 'p' THEN '[3]' WHEN 'q' THEN '["3"]' WHEN 'r' THEN '["x"]' ELSE '["X"]' END`,
      {},
    );
    const store = new SqlServerPassageStore({
      queryable: source,
      passages: 'docs_passages',
      metadata: (columns) => ({
        year: Number(columns['year']),
        tags: columns['tags'],
      }),
    });
    const vectors = new SqlServerPassageVectors({
      store,
      table: 'docs_passage_vectors',
    });
    const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });

    // Act
    const byYear = (
      await new SqlServerEmbeddingRetriever({
        search: new ExactSearch(vectors),
        model,
        grouping: new FieldCollapse({ field: 'metadata.year' }),
      }).retrieve('rotate a key')
    ).passages;
    const byTag = (
      await new SqlServerEmbeddingRetriever({
        search: new ExactSearch(vectors),
        model,
        grouping: new FieldCollapse({ field: 'metadata.tags' }),
      }).retrieve('rotate a key')
    ).passages;

    // Assert
    assert.deepEqual(
      byYear.map(({ passage, collapse }) => [passage.id, collapse.values]),
      [
        ['p', [2025]],
        ['r', [2024]],
      ],
    );
    assert.deepEqual(
      byTag.map(({ passage, collapse }) => [passage.id, collapse.values]),
      [
        ['p', [3]],
        ['q', ['3']],
        ['r', ['x']],
        ['s', ['X']],
      ],
    );
  },
);

test(
  'under ExactSearch, a batch groups the hits of each query apart, so topK counts the heads of each query, and a head gives its vector when the call asks',
  { skip: emulation },
  async () => {
    // Arrange: sources A and B each hold two passages.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'a1', source: 'A', seq: 0, vector: [1, 0, 0, 0] },
      { id: 'a2', source: 'A', seq: 1, vector: [1, 1, 1, 1] },
      { id: 'b1', source: 'B', seq: 0, vector: [0, 1, 0, 0] },
      { id: 'b2', source: 'B', seq: 1, vector: [0, 1, 1, 0] },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectorsOver(source)),
      model: embeddingModel({ first: [1, 0, 0, 0], second: [0, 1, 0, 0] }),
      grouping: new FieldCollapse({ field: 'source' }),
    });

    // Act
    const [first, second] = await retriever.retrieveMany(['first', 'second'], {
      topK: 2,
      includeVectors: true,
    });

    // Assert
    assert.deepEqual(
      first?.passages.map(({ passage, score, vector, collapse }) => [
        passage.id,
        score,
        vector,
        collapse.values,
      ]),
      [
        ['a1', 1, [1, 0, 0, 0], ['A']],
        ['b1', 0, [0, 1, 0, 0], ['B']],
      ],
    );
    assert.deepEqual(
      second?.passages.map(({ passage, score }) => [passage.id, score]),
      [
        ['b1', 1],
        ['a2', 0.5],
      ],
    );
  },
);

test(
  "under ExactSearch, a grouping that a host writes through GroupingSql runs in the search's statement: here each source's first passage heads it, with its own score",
  { skip: emulation },
  async () => {
    // Arrange: in source A the passage at seq 0 is not the best.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'a0', source: 'A', seq: 0, vector: [0, 1, 0, 0] },
      { id: 'a1', source: 'A', seq: 1, vector: [1, 0, 0, 0] },
      { id: 'b0', source: 'B', seq: 0, vector: [1, 1, 1, 1] },
      { id: 'b1', source: 'B', seq: 1, vector: [-1, 0, 0, 0] },
    ]);
    const firstOfSource: Grouping<
      StoredPassage,
      'similarity',
      { readonly field: 'source'; readonly nullPolicy: 'collapse' }
    > = {
      keys: { field: 'source', nullPolicy: 'collapse' },
      heads: (hits, sql) => {
        const [hit, first] = [sql.alias(), sql.alias()];
        return sql.sql`
          SELECT ${first}."query" AS "query", ${first}."id" AS "id", max(${first}."score") AS "score",
            ${sql.collapse({ field: 'source', nullPolicy: 'collapse', values: sql.collect(sql.sql`${first}."source"`, sql.sql`${first}."source"`) })} AS "collapse"
          FROM (
            SELECT ${sql.query(hit)} AS "query", ${sql.id(hit)} AS "id", ${sql.score(hit)} AS "score", ${sql.field(hit, 'source')} AS "source",
              ROW_NUMBER() OVER (PARTITION BY ${sql.query(hit)}, ${sql.field(hit, 'source')} ORDER BY ${sql.field(hit, 'seq')}) AS "rank"
            FROM (${hits}) ${hit}
          ) ${first}
          WHERE ${first}."rank" = ${sql.bind(1)}
          GROUP BY ${first}."query", ${first}."id"`;
      },
      members: (hits, sql) => {
        const hit = sql.alias();
        return sql.sql`
          SELECT ${sql.query(hit)} AS "query", FIRST_VALUE(${sql.id(hit)}) OVER (PARTITION BY ${sql.query(hit)}, ${sql.field(hit, 'source')} ORDER BY ${sql.field(hit, 'seq')}) AS "head", ${sql.id(hit)} AS "id", ${sql.score(hit)} AS "score"
          FROM (${hits}) ${hit}`;
      },
    };
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectorsOver(source)),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
      grouping: firstOfSource,
    });

    // Act
    const heads = (await retriever.retrieve('rotate a key')).passages;

    // Assert
    assert.deepEqual(
      heads.map(({ passage, score, collapse }) => [
        passage.id,
        score,
        collapse,
      ]),
      [
        ['b0', 0.5, { field: 'source', nullPolicy: 'collapse', values: ['B'] }],
        ['a0', 0, { field: 'source', nullPolicy: 'collapse', values: ['A'] }],
      ],
    );
  },
);

test(
  'under ExactSearch and a grouping, a scoreThreshold keeps the heads whose group score is at least the threshold',
  { skip: emulation },
  async () => {
    // Arrange: A heads with 1, B with about 0.707, C with 0.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [
      { id: 'a1', source: 'A', vector: [1, 0, 0, 0] },
      { id: 'b1', source: 'B', vector: [1, 1, 0, 0] },
      { id: 'c1', source: 'C', vector: [0, 1, 0, 0] },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectorsOver(source)),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
      grouping: new FieldCollapse({ field: 'source' }),
      scoreThreshold: 0.5,
    });

    // Act
    const heads = (await retriever.retrieve('rotate a key')).passages;

    // Assert
    assert.deepEqual(
      heads.map(({ passage, collapse }) => [passage.id, collapse.values]),
      [
        ['a1', ['A']],
        ['b1', ['B']],
      ],
    );
  },
);

test(
  'under ExactSearch, InnerHits gives each head the other passages of its group, best first, at most size of them, and the total of them all; a head past topK gives none',
  { skip: emulation },
  async () => {
    // Arrange: A holds a1 and 3 more; B holds b1 and b2.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    const vectors = await tagged(source, [
      { id: 'a1', source: 'A', vector: v10, tags: null },
      { id: 'a2', source: 'A', vector: v08, tags: null },
      { id: 'a3', source: 'A', vector: v06, tags: null },
      { id: 'a4', source: 'A', vector: v05, tags: null },
      { id: 'b1', source: 'B', vector: v00, tags: null },
      { id: 'b2', source: 'B', vector: vm05, tags: null },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
      grouping: new InnerHits({
        over: new FieldCollapse({ field: 'source' }),
        size: 2,
      }),
    });
    const plain = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    });

    // Act
    const one = (await retriever.retrieve('rotate a key', { topK: 1 }))
      .passages;
    const [first] = one;
    const both = (await retriever.retrieve('rotate a key', { topK: 2 }))
      .passages;

    // Assert
    const scores = new Map(
      (await plain.retrieve('rotate a key', { topK: 100 })).passages.map(
        ({ passage, score }) => [passage.id, score],
      ),
    );
    const score = (id: string): [string, number | undefined] => [
      id,
      scores.get(id),
    ];
    assert.deepEqual([first?.passage.id, first?.innerHits.total], ['a1', 3]);
    assert.deepEqual(members(first), [score('a2'), score('a3')]);
    assert.deepEqual(first?.innerHits.hits[0]?.passage, {
      id: 'a2',
      source: 'A',
      seq: 0,
      start: 0,
      end: 10,
      text: 'text of a2',
      metadata: { tags: null },
    });
    assert.deepEqual(ids(one), ['a1']);
    assert.deepEqual(
      both.map((head) => [
        head.passage.id,
        members(head),
        head.innerHits.total,
      ]),
      [
        ['a1', [score('a2'), score('a3')], 3],
        ['b1', [score('b2')], 1],
      ],
    );
  },
);

test(
  'under ExactSearch, a head that heads several groups of a multi-valued field gets the members of each of them, and none of a group that another passage heads; each query of a batch has its own',
  { skip: emulation },
  async () => {
    // Arrange: for the first query m heads x and y, o heads z; for the second
    // n heads x, o heads y and z, so m is a member of n and of o.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    const vectors = await tagged(source, [
      { id: 'm', vector: v10, tags: '["x","y"]' },
      { id: 'n', vector: v08, tags: '["x"]' },
      { id: 'o', vector: v06, tags: '["y","z"]' },
      { id: 'p', vector: v05, tags: '["z"]' },
      { id: 'q', vector: v00, tags: '["w"]' },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ first: [1, 0, 0, 0], second: [0, 1, 0, 0] }),
      grouping: new InnerHits({
        over: new FieldCollapse({ field: 'metadata.tags' }),
      }),
    });

    // Act
    const [first, second] = await retriever.retrieveMany(['first', 'second'], {
      includeVectors: true,
    });

    // Assert
    const shape = (
      heads: typeof first extends { readonly passages: infer H } | undefined
        ? H
        : never,
    ) =>
      heads.map((head) => [
        head.passage.id,
        head.collapse.values,
        head.innerHits.hits.map(({ passage }) => passage.id),
        head.innerHits.total,
      ]);
    assert.deepEqual(shape(first?.passages ?? []), [
      ['m', ['x', 'y'], ['n', 'o'], 2],
      ['o', ['z'], ['p'], 1],
      ['q', ['w'], [], 0],
    ]);
    assert.deepEqual(shape(second?.passages ?? []), [
      ['q', ['w'], [], 0],
      ['o', ['y', 'z'], ['p', 'm'], 2],
      ['n', ['x'], ['m'], 1],
    ]);
    assert.deepEqual(first?.passages[0]?.innerHits.hits[0]?.vector, v08);
  },
);

test(
  'under ExactSearch, under a chain, the members of a head come from every level: the passages of each head below that it collapsed, not the passages that share its value',
  { skip: emulation },
  async () => {
    // Arrange: S1 and S2 are of p, so s1a heads S2 too; s2b of S2 is of q,
    // so it falls under s1a, not under s3a, the head of q.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    const vectors = await tagged(source, [
      { id: 's1a', source: 'S1', vector: v10, tags: '["p"]' },
      { id: 's1b', source: 'S1', vector: v06, tags: '["p"]' },
      { id: 's2a', source: 'S2', vector: v08, tags: '["p"]' },
      { id: 's2b', source: 'S2', vector: vm05, tags: '["q"]' },
      { id: 's3a', source: 'S3', vector: v00, tags: '["q"]' },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
      grouping: new InnerHits({
        over: new FieldCollapse({
          field: 'metadata.tags',
          over: new FieldCollapse({ field: 'source' }),
        }),
      }),
    });
    const plain = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    });

    // Act
    const heads = (await retriever.retrieve('rotate a key')).passages;

    // Assert
    const scores = new Map(
      (await plain.retrieve('rotate a key', { topK: 100 })).passages.map(
        ({ passage, score }) => [passage.id, score],
      ),
    );
    const score = (id: string): [string, number | undefined] => [
      id,
      scores.get(id),
    ];
    assert.deepEqual(
      heads.map((head) => [
        head.passage.id,
        members(head),
        head.innerHits.total,
      ]),
      [
        ['s1a', [score('s2a'), score('s1b'), score('s2b')], 3],
        ['s3a', [], 0],
      ],
    );
  },
);

test(
  "under ExactSearch, a collapse of the members keeps the best member of each value of its field, none of a value of the head's, and one of the passages without a value; 3 of them are given when the size is absent, and the total counts every member before that collapse, as Elasticsearch and Solr count the group",
  { skip: emulation },
  async () => {
    // Arrange: every passage is of A; a1 heads it with p.
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    const vectors = await tagged(source, [
      { id: 'a1', source: 'A', vector: v10, tags: '["p"]' },
      { id: 'a2', source: 'A', vector: v08, tags: '["p"]' },
      { id: 'a3', source: 'A', vector: v06, tags: '["q"]' },
      { id: 'a4', source: 'A', vector: v05, tags: '["q"]' },
      { id: 'a5', source: 'A', vector: v00, tags: '["r"]' },
      { id: 'a6', source: 'A', vector: vm05, tags: null },
      { id: 'a7', source: 'A', vector: vm06, tags: null },
      { id: 'a8', source: 'A', vector: vm08, tags: '["s"]' },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
      grouping: new InnerHits({
        over: new FieldCollapse({ field: 'source' }),
        collapse: { field: 'metadata.tags' },
      }),
    });
    const plain = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    });

    // Act
    const [head] = (await retriever.retrieve('rotate a key')).passages;

    // Assert
    const scores = new Map(
      (await plain.retrieve('rotate a key', { topK: 100 })).passages.map(
        ({ passage, score }) => [passage.id, score],
      ),
    );
    const score = (id: string): [string, number | undefined] => [
      id,
      scores.get(id),
    ];
    assert.deepEqual(
      [head?.passage.id, members(head), head?.innerHits.total],
      ['a1', [score('a3'), score('a5'), score('a6')], 7],
    );
  },
);

test(
  'under ExactSearch, an InnerHits of size 0 gives each head the total of its members only, with no list of hits, counted before the collapse of the members',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    const vectors = await tagged(source, [
      { id: 'a1', source: 'A', vector: v10, tags: null },
      { id: 'a2', source: 'A', vector: v08, tags: '["q"]' },
      { id: 'a3', source: 'A', vector: v06, tags: '["q"]' },
    ]);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectors),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
      grouping: new InnerHits({
        over: new FieldCollapse({ field: 'source' }),
        size: 0,
        collapse: { field: 'metadata.tags' },
      }),
    });

    // Act
    const heads = (await retriever.retrieve('rotate a key')).passages;

    // Assert
    assert.deepEqual(
      heads.map(({ passage, innerHits }) => [passage.id, innerHits]),
      [['a1', { total: 2 }]],
    );
  },
);

test(
  'the grouping SQL of a vector search states its scale, similarity, which a group score of the host reads',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await contract(source, [{ id: 'a1', vector: [1, 0, 0, 0] }]);
    const scales: string[] = [];
    const recordsScale: GroupScore<ScoreScale> = {
      aggregate: (score, sql) => {
        scales.push(sql.scale);
        return sql.sql`max(${score})`;
      },
    };
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectorsOver(source)),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
      grouping: new FieldCollapse({
        field: 'source',
        groupScore: recordsScale,
      }),
    });

    // Act
    const heads = (await retriever.retrieve('rotate a key')).passages;

    // Assert
    assert.deepEqual(ids(heads), ['a1']);
    assert.deepEqual(scales, ['similarity']);
  },
);

/**
 * The work of each statement of the last search in this database, in order,
 * from its actual plan, which the test turned on: whether it compares
 * vectors, how many expressions parse text into a vector (`parses`), how many
 * rows reach the expressions that write a stored vector as text (`texts`) and
 * how often `FOR JSON`, a `UDX`, ran (`jsons`). A plan counts no run of a
 * CAST, so `texts` is the rows of the operator that feeds it. The plans of
 * this database are picked before any is read: the server is shared, and a
 * plan of a database that another test drops at that moment is error 952. A
 * sum of no rows is `0.0E0`, which is a FLOAT and no INT.
 */
async function searchWork(source: MssqlDataSource) {
  const rows = await source.query(
    `
    DECLARE @plans TABLE (handle VARBINARY(64) PRIMARY KEY);
    INSERT INTO @plans
    SELECT DISTINCT s.plan_handle FROM sys.dm_exec_query_stats s CROSS APPLY sys.dm_exec_plan_attributes(s.plan_handle) a
    WHERE a.attribute = 'dbid' AND CAST(a.value AS INT) = DB_ID();
    WITH XMLNAMESPACES (DEFAULT 'http://schemas.microsoft.com/sqlserver/2004/07/showplan')
    SELECT
      s.x.exist('.//Intrinsic[@FunctionName="vector_distance"]') AS compares,
      s.x.value('count(.//Convert[@DataType="vector"])', 'INT') AS parses,
      (
        SELECT ISNULL(SUM(o.x.value('sum((.//RelOp[RunTimeInformation])[1]/RunTimeInformation/RunTimeCountersPerThread/@ActualRows)', 'FLOAT')), 0)
        FROM s.x.nodes('.//RelOp[ComputeScalar/DefinedValues//Convert[@DataType="nvarchar(max)"]//ColumnReference[@Column="vector"]]') o(x)
      ) AS texts,
      s.x.value('sum(.//RelOp[@PhysicalOp="UDX"]/RunTimeInformation/RunTimeCountersPerThread/@ActualExecutions)', 'FLOAT') AS jsons
    FROM @plans h CROSS APPLY sys.dm_exec_query_plan_stats(h.handle) p
    CROSS APPLY p.query_plan.nodes('//StmtSimple[QueryPlan]') s(x)
    WHERE p.query_plan.exist('//Intrinsic[@FunctionName="vector_distance"]') = 1
    ORDER BY s.x.value('@StatementId', 'INT')`,
    {},
  );
  return rows.map(({ compares, parses, texts, jsons }) => ({
    compares,
    parses,
    texts,
    jsons,
  }));
}

const tenSources = Array.from({ length: 40 }, (_, i) => ({
  id: `p${i}`,
  source: `doc-${i % 10}`,
  vector: [40 - i, i, 1, 0],
}));

void test.each(
  [
    { name: 'no grouping', given: 2, grouping: undefined },
    {
      name: 'a FieldCollapse',
      given: 2,
      grouping: new FieldCollapse({ field: 'source' }),
    },
    {
      name: 'an InnerHits',
      // Two heads, and one member of each.
      given: 4,
      grouping: new InnerHits({
        over: new FieldCollapse({ field: 'source' }),
        size: 1,
      }),
    },
  ],
  ({ name, given, grouping }) =>
    test(
      `under ExactSearch with ${name}, SQL Server parses the query vectors before it compares a passage, and writes the vectors of the result only as text`,
      { skip: emulation },
      async () => {
        // Arrange
        await using database = await server().database();
        await using source = new MssqlDataSource(database.config);
        await source.query(
          'ALTER DATABASE SCOPED CONFIGURATION SET LAST_QUERY_PLAN_STATS = ON',
          {},
        );
        await contract(source, tenSources);
        const search = new ExactSearch(vectorsOver(source));
        const model = embeddingModel({ 'rotate a key': [1, 0, 0, 0] });
        const retriever =
          grouping === undefined
            ? new SqlServerEmbeddingRetriever({ search, model })
            : new SqlServerEmbeddingRetriever({ search, model, grouping });

        // Act
        await retriever.retrieve('rotate a key', { topK: 2 });

        // Assert
        const work = await searchWork(source);
        assert.deepEqual(
          work.map(({ compares, parses, texts }) => ({
            compares,
            parses,
            texts,
          })),
          [
            { compares: false, parses: 1, texts: 0 },
            { compares: true, parses: 0, texts: given },
          ],
        );
      },
    ),
);

test(
  'under ExactSearch with no grouping, SQL Server writes the JSON of the passages of the result only, not of each passage it compares',
  { skip: emulation },
  async () => {
    // Arrange
    await using database = await server().database();
    await using source = new MssqlDataSource(database.config);
    await source.query(
      'ALTER DATABASE SCOPED CONFIGURATION SET LAST_QUERY_PLAN_STATS = ON',
      {},
    );
    await contract(source, tenSources);
    const retriever = new SqlServerEmbeddingRetriever({
      search: new ExactSearch(vectorsOver(source)),
      model: embeddingModel({ 'rotate a key': [1, 0, 0, 0] }),
    });

    // Act
    await retriever.retrieve('rotate a key', { topK: 2 });

    // Assert
    const work = await searchWork(source);
    assert.deepEqual(
      work.map(({ compares, jsons }) => ({ compares, jsons })),
      [
        { compares: false, jsons: 0 },
        { compares: true, jsons: 2 },
      ],
    );
  },
);
