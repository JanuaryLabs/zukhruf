import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';
import {
  APICallError,
  type EmbeddingModel,
  LoadAPIKeyError,
  NoSuchModelError,
} from 'ai';
import {
  MockEmbeddingModelV4,
  MockLanguageModelV4,
  MockRerankingModelV4,
} from 'ai/test';

import { report } from '@zukhruf/errors';
import { ModelCallError } from '@zukhruf/model-middleware/calls';
import { open } from '@zukhruf/sqlite-open';
import { Vector } from '@zukhruf/vectors';
import { install, toSql } from '@zukhruf/vectors/sqlite';

import {
  EmbeddingRerankRetriever,
  FusionRetriever,
  HydeRetriever,
  MaximalMarginalRelevance,
  ModelUnavailableError,
  MultiQueryRetriever,
  NoRetrieverAnsweredError,
  PostprocessingRetriever,
  RerankRetriever,
  type Retriever,
} from './index.ts';
import {
  SqliteEmbeddingRetriever,
  SqliteExactSearch,
  SqlitePassageStore,
  SqlitePassageVectors,
} from './sqlite.ts';
import { LiveRetriever } from './testing/live-retriever.ts';

const QUERY = 'rotate a key';

// The AI SDK does not send a 401 again, so no test waits for its back-off.
const refused = () =>
  new APICallError({
    message: 'User not found.',
    url: 'https://provider.test/v1',
    requestBodyValues: {},
    statusCode: 401,
    isRetryable: false,
  });
const REFUSED = 'The model call failed with HTTP 401: User not found.';

/** An embedding model that throws `error()` in each call that has a text that `fails` picks. */
const embedding = (
  error: () => Error = refused,
  fails: (text: string) => boolean = () => true,
) =>
  new MockEmbeddingModelV4({
    provider: 'test',
    modelId: 'mini',
    maxEmbeddingsPerCall: 100,
    doEmbed: async ({ values }) => {
      if (values.some(fails)) throw error();
      return { embeddings: values.map(() => [1, 0]), warnings: [] };
    },
  });

const language = () =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      throw refused();
    },
  });

/** The SQLite engine over one stored passage, whose vector the model test/mini made. */
function engine(model: EmbeddingModel) {
  const database = open(':memory:');
  install(database);
  database.exec(`
    CREATE TABLE passages (id TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL, text TEXT NOT NULL) STRICT;
    CREATE TABLE vectors (id TEXT PRIMARY KEY, vector BLOB NOT NULL, model TEXT NOT NULL) STRICT;
    INSERT INTO passages VALUES ('stored', 'stored', 0, 0, 6, 'stored');
  `);
  database
    .prepare('INSERT INTO vectors VALUES (?, ?, ?)')
    .run('stored', toSql(Vector.from([1, 0])), 'test/mini (2 dimensions)');
  const store = new SqlitePassageStore({
    database,
    passages: 'passages',
    metadata: (columns) => columns,
  });
  return {
    retriever: new SqliteEmbeddingRetriever({
      model,
      search: new SqliteExactSearch(
        new SqlitePassageVectors({ store, table: 'vectors' }),
      ),
    }),
    [Symbol.dispose]: () => database.close(),
  };
}

/** A live source that gives a vector too, which MaximalMarginalRelevance needs. */
const web: Retriever = {
  unavailable: [],
  retrieve: async () => ({
    passages: [
      {
        passage: { id: 'web', source: 'web', text: 'web', metadata: {} },
        vector: [1, 0],
      },
    ],
    failures: new Map(),
  }),
};

const holding = (retriever: Retriever) => ({
  retriever,
  [Symbol.dispose]: () => {},
});

const callers: readonly (readonly [
  name: string,
  make: () => Disposable & { readonly retriever: Retriever },
])[] = [
  ['a SqliteEmbeddingRetriever', () => engine(embedding())],
  [
    'an EmbeddingRerankRetriever, for the query',
    () =>
      holding(
        new EmbeddingRerankRetriever({
          retriever: web,
          model: embedding(refused, (text) => text === QUERY),
        }),
      ),
  ],
  [
    'an EmbeddingRerankRetriever, for the passages',
    () =>
      holding(
        new EmbeddingRerankRetriever({
          retriever: web,
          model: embedding(refused, (text) => text === 'web'),
        }),
      ),
  ],
  [
    'a RerankRetriever',
    () =>
      holding(
        new RerankRetriever({
          retriever: web,
          model: new MockRerankingModelV4({
            doRerank: async () => {
              throw refused();
            },
          }),
        }),
      ),
  ],
  [
    'a HydeRetriever',
    () => holding(new HydeRetriever({ retriever: web, model: language() })),
  ],
  [
    'a MultiQueryRetriever',
    () =>
      holding(new MultiQueryRetriever({ retriever: web, model: language() })),
  ],
  [
    'a PostprocessingRetriever with MaximalMarginalRelevance',
    () =>
      holding(
        new PostprocessingRetriever({
          retriever: web,
          postprocessors: [
            new MaximalMarginalRelevance({ model: embedding(), topK: 1 }),
          ],
        }),
      ),
  ],
];

void test.each(callers, ([name, make]) =>
  test(`when the provider refuses the model call of ${name}, a fusion gives the passages of the other retriever and names this one with the reason (#6629)`, async () => {
    // Arrange
    using caller = make();
    const fusion = new FusionRetriever({
      retrievers: {
        model: { retriever: caller.retriever },
        words: { retriever: new LiveRetriever(['w1', 'w2']) },
      },
    });

    // Act
    const { passages, failures } = await fusion.retrieve(QUERY);

    // Assert
    assert.deepEqual(
      passages.map(({ passage }) => passage.id),
      ['w1', 'w2'],
    );
    assert.deepEqual([...failures.keys()], ['model']);
    const failure = failures.get('model');
    assert.ok(failure instanceof ModelUnavailableError);
    assert.equal(failure.message, REFUSED);
  }),
);

test('retrieveMany of an embedding retriever rejects with a ModelUnavailableError when the provider refuses the model call', async () => {
  // Arrange
  using caller = engine(embedding());

  // Act and Assert
  await assert.rejects(caller.retriever.retrieveMany([QUERY, 'other']), {
    name: 'ModelUnavailableError',
    message: REFUSED,
  });
});

test('a query bundle with several texts to embed rejects with a ModelUnavailableError when the provider refuses the model call', async () => {
  // Arrange
  using caller = engine(embedding());

  // Act and Assert
  await assert.rejects(
    caller.retriever.retrieve({
      query: QUERY,
      customEmbeddings: [QUERY, 'other'],
    }),
    { name: 'ModelUnavailableError', message: REFUSED },
  );
});

void test.each(
  [
    ['a refusal', refused, { kind: 'refused', statusCode: 401 }],
    [
      'no answer from the network',
      () =>
        new APICallError({
          message: 'Cannot connect to API: connect ECONNREFUSED',
          url: 'https://provider.test/v1',
          requestBodyValues: {},
          isRetryable: false,
        }),
      { kind: 'no-answer' },
    ],
    [
      'a missing key',
      () => new LoadAPIKeyError({ message: 'The API key is missing.' }),
      { kind: 'not-configured' },
    ],
    [
      'an unknown model',
      () =>
        new NoSuchModelError({ modelId: 'mini', modelType: 'embeddingModel' }),
      { kind: 'no-such-model', modelId: 'mini' },
    ],
  ] as const,
  ([what, error, kind]) =>
    test(`${what} makes the retriever unavailable, and the cause of its error gives the kind`, async () => {
      // Arrange
      using caller = engine(embedding(error));
      const fusion = new FusionRetriever({
        retrievers: {
          model: { retriever: caller.retriever },
          words: { retriever: new LiveRetriever(['w1']) },
        },
      });

      // Act
      const { failures } = await fusion.retrieve(QUERY);

      // Assert
      const failure = failures.get('model');
      assert.ok(failure instanceof ModelUnavailableError);
      assert.ok(failure.cause instanceof ModelCallError);
      assert.deepEqual(failure.cause.failure, kind);
    }),
);

test('a host postprocessor that calls a model through MaximalMarginalRelevance and does not declare ModelUnavailableError rejects the fusion', async () => {
  // Arrange
  const diversity = new MaximalMarginalRelevance({
    model: embedding(),
    topK: 1,
  });
  const fusion = new FusionRetriever({
    retrievers: {
      model: {
        retriever: new PostprocessingRetriever({
          retriever: web,
          postprocessors: [
            {
              unavailable: [],
              postprocess: (passages, query) =>
                diversity.postprocess(passages, query),
            },
          ],
        }),
      },
      words: { retriever: new LiveRetriever(['w1']) },
    },
  });

  // Act
  const error = await rejection(fusion.retrieve(QUERY));

  // Assert
  assert.ok(error instanceof ModelUnavailableError);
});

test('report of @zukhruf/errors gives the reason once and no stack, since a person can fix it, for the retriever alone and for a fusion of it only', async () => {
  // Arrange
  using caller = engine(embedding());
  const fusion = new FusionRetriever({
    retrievers: { model: { retriever: caller.retriever } },
  });

  // Act
  const alone = await rejection(caller.retriever.retrieve(QUERY));
  const fused = await rejection(fusion.retrieve(QUERY));

  // Assert
  assert.deepEqual(report(alone), { kind: 'operational', message: REFUSED });
  assert.ok(fused instanceof NoRetrieverAnsweredError);
  assert.deepEqual(report(fused), {
    kind: 'operational',
    message: `No retriever answered: model\n${REFUSED}`,
  });
});

type Engine = ReturnType<typeof engine>['retriever'];
void test.each(
  [
    [
      'retrieve of an embedding retriever',
      (model, signal) =>
        withEngine(model, (it) => it.retrieve(QUERY, { signal })),
    ],
    [
      'retrieveMany of an embedding retriever',
      (model, signal) =>
        withEngine(model, (it) => it.retrieveMany([QUERY], { signal })),
    ],
    [
      'postprocess of MaximalMarginalRelevance',
      async (model, signal) =>
        await new MaximalMarginalRelevance({ model, topK: 1 }).postprocess(
          (await web.retrieve(QUERY)).passages,
          QUERY,
          { signal },
        ),
    ],
  ] as const satisfies readonly (readonly [
    string,
    (model: EmbeddingModel, signal: AbortSignal) => Promise<unknown>,
  ])[],
  ([name, call]) =>
    test(`${name} rejects with the reason of a caller that aborts while the answer of the provider arrives, which the AI SDK gives as a failed call`, async () => {
      // Arrange
      const caller = new AbortController();
      const reason = new Error('the caller left');
      const model = embedding(() => {
        caller.abort(reason);
        return refused();
      });

      // Act
      const error = await rejection(call(model, caller.signal));

      // Assert
      assert.equal(error, reason);
    }),
);

test('an error of the model that is no failed call is a bug, so the fusion rejects with that error', async () => {
  // Arrange
  const bug = new TypeError('the middleware of the host is broken');
  using caller = engine(embedding(() => bug));
  const fusion = new FusionRetriever({
    retrievers: {
      model: { retriever: caller.retriever },
      words: { retriever: new LiveRetriever(['w1']) },
    },
  });

  // Act
  const error = await rejection(fusion.retrieve(QUERY));

  // Assert
  assert.equal(error, bug);
});

async function withEngine<T>(
  model: EmbeddingModel,
  act: (retriever: Engine) => Promise<T>,
): Promise<T> {
  using caller = engine(model);
  return await act(caller.retriever);
}

const rejection = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => assert.fail('the call answered'),
    (error: unknown) => error,
  );
