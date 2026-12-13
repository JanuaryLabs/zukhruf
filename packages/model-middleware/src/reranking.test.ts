import assert from 'node:assert/strict';

import type { JSONObject, RerankingModelV4CallOptions } from '@ai-sdk/provider';
import { rerank } from 'ai';
import { MockRerankingModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import {
  MemoryModelCacheStore,
  type ModelCacheStore,
  rerankingCacheMiddleware,
  wrapRerankingModel,
} from './index.ts';

// A real reranker cannot run in CI. This stand-in is a pointwise reranker at
// the provider boundary, as a cross-encoder is: it gives each document the
// score that the test names for its text (or the JSON of its object), fails
// on a document the test did not name, sorts by score and cuts to topN as a
// provider does, and records each call.
function reranker(
  scores: Record<string, number>,
  identity: { provider?: string; modelId?: string } = {},
): { model: MockRerankingModelV4; calls: RerankingModelV4CallOptions[] } {
  const calls: RerankingModelV4CallOptions[] = [];
  const model = new MockRerankingModelV4({
    provider: identity.provider ?? 'test-provider',
    modelId: identity.modelId ?? 'test-reranker',
    doRerank: async (options) => {
      calls.push(options);
      const ranking = options.documents.values
        .map((document, index) => {
          const text =
            typeof document === 'string' ? document : JSON.stringify(document);
          const relevanceScore = scores[text];
          if (relevanceScore === undefined)
            throw new Error(`The test names no score for ${text}`);
          return { index, relevanceScore };
        })
        .sort((a, b) => b.relevanceScore - a.relevanceScore);
      return {
        ranking:
          options.topN === undefined ? ranking : ranking.slice(0, options.topN),
      };
    },
  });
  return { model, calls };
}

function documentsOf(calls: RerankingModelV4CallOptions[]): unknown[][] {
  return calls.map(({ documents }) => documents.values);
}

// What a caller reads of a rerank: each document with its index and score, in order.
function read(result: Awaited<ReturnType<typeof rerank>>) {
  return result.ranking.map(({ originalIndex, score, document }) => [
    originalIndex,
    score,
    document,
  ]);
}

test('a call whose documents all hit calls no model, and gives the ranking of the first call', async () => {
  // Arrange
  const { model, calls } = reranker({ a: 0.2, b: 0.9, c: 0.5 });
  const cached = wrapRerankingModel({
    model,
    middleware: rerankingCacheMiddleware({
      store: new MemoryModelCacheStore(),
    }),
  });
  const first = await rerank({
    model: cached,
    query: 'q',
    documents: ['a', 'b', 'c'],
  });

  // Act
  const second = await rerank({
    model: cached,
    query: 'q',
    documents: ['a', 'b', 'c'],
  });

  // Assert
  assert.deepEqual(documentsOf(calls), [['a', 'b', 'c']]);
  assert.deepEqual(read(second), read(first));
  assert.deepEqual(read(second), [
    [1, 0.9, 'b'],
    [2, 0.5, 'c'],
    [0, 0.2, 'a'],
  ]);
});

test('a partial hit calls the model once with the distinct misses only, without topN, and with the query, signal, headers and provider options of the call', async () => {
  // Arrange
  const { model, calls } = reranker({ a: 0.2, b: 0.9, c: 0.5, d: 0.7 });
  const cached = wrapRerankingModel({
    model,
    middleware: rerankingCacheMiddleware({
      store: new MemoryModelCacheStore(),
    }),
  });
  const providerOptions = { 'test-provider': { instruction: 'rank' } };
  await rerank({
    model: cached,
    query: 'q',
    documents: ['a'],
    providerOptions,
  });
  const controller = new AbortController();

  // Act
  await rerank({
    model: cached,
    query: 'q',
    documents: ['c', 'a', 'd', 'c', 'b'],
    topN: 2,
    abortSignal: controller.signal,
    headers: { 'x-tenant': 'acme' },
    providerOptions,
  });

  // Assert
  assert.deepEqual(documentsOf(calls), [['a'], ['c', 'd', 'b']]);
  const call = calls[1];
  assert.equal(call?.topN, undefined);
  assert.equal(call?.query, 'q');
  assert.equal(call?.abortSignal, controller.signal);
  assert.equal(call?.headers?.['x-tenant'], 'acme');
  assert.deepEqual(call?.providerOptions, providerOptions);
});

test('the answer holds every document, duplicates too, sorted by score with ties by the original index, and cut to topN, the same for a hit and a miss', async () => {
  // Arrange
  const { model } = reranker({ a: 0.5, b: 0.9, c: 0.5, d: 0.1 });
  const cached = wrapRerankingModel({
    model,
    middleware: rerankingCacheMiddleware({
      store: new MemoryModelCacheStore(),
    }),
  });
  const call = () =>
    rerank({
      model: cached,
      query: 'q',
      documents: ['c', 'd', 'a', 'b', 'c'],
      topN: 4,
    });

  // Act
  const miss = await call();
  const hit = await call();

  // Assert
  const expected = [
    [3, 0.9, 'b'],
    [0, 0.5, 'c'],
    [2, 0.5, 'a'],
    [4, 0.5, 'c'],
  ];
  assert.deepEqual(read(miss), expected);
  assert.deepEqual(read(hit), expected);
});

test('another query, provider options, model id or provider is a miss', async () => {
  // Arrange
  const store = new MemoryModelCacheStore();
  const first = reranker({ a: 0.1 });
  const otherModel = reranker({ a: 0.2 }, { modelId: 'other-reranker' });
  const otherProvider = reranker({ a: 0.3 }, { provider: 'other-provider' });
  const wrap = (model: MockRerankingModelV4) =>
    wrapRerankingModel({
      model,
      middleware: rerankingCacheMiddleware({ store }),
    });
  await rerank({ model: wrap(first.model), query: 'q', documents: ['a'] });

  // Act
  const scores = await Promise.all([
    rerank({ model: wrap(otherModel.model), query: 'q', documents: ['a'] }),
    rerank({ model: wrap(otherProvider.model), query: 'q', documents: ['a'] }),
    rerank({ model: wrap(first.model), query: 'other q', documents: ['a'] }),
    rerank({
      model: wrap(first.model),
      query: 'q',
      documents: ['a'],
      providerOptions: { 'test-provider': { instruction: 'rank' } },
    }),
  ]);

  // Assert
  assert.deepEqual(
    scores.map(({ ranking }) => ranking[0]?.score),
    [0.2, 0.3, 0.1, 0.1],
  );
  assert.equal(otherModel.calls.length, 1);
  assert.equal(otherProvider.calls.length, 1);
  assert.equal(first.calls.length, 3);
});

test('object documents are kept by their JSON, and the miss call gets them as objects', async () => {
  // Arrange
  const one: JSONObject = { id: 1, text: 'a' };
  const two: JSONObject = { id: 2, text: 'b' };
  const { model, calls } = reranker({
    [JSON.stringify(one)]: 0.4,
    [JSON.stringify(two)]: 0.6,
  });
  const cached = wrapRerankingModel({
    model,
    middleware: rerankingCacheMiddleware({
      store: new MemoryModelCacheStore(),
    }),
  });
  await rerank({ model: cached, query: 'q', documents: [one] });

  // Act
  const result = await rerank({
    model: cached,
    query: 'q',
    documents: [{ ...one }, two],
  });

  // Assert
  assert.deepEqual(
    calls.map(({ documents }) => documents),
    [
      { type: 'object', values: [one] },
      { type: 'object', values: [two] },
    ],
  );
  assert.deepEqual(read(result), [
    [1, 0.6, two],
    [0, 0.4, one],
  ]);
});

void test.each(
  [
    {
      name: 'leaves a miss out, as a provider that cuts the list by default does',
      ranking: [{ index: 1, relevanceScore: 0.5 }],
      message: 'The model ranked 1 of 2 documents.',
    },
    {
      name: 'ranks a miss twice',
      ranking: [
        { index: 0, relevanceScore: 0.5 },
        { index: 0, relevanceScore: 0.4 },
      ],
      message: 'The model ranked the document 0 twice.',
    },
    {
      name: 'gives an index out of range',
      ranking: [
        { index: 0, relevanceScore: 0.5 },
        { index: 2, relevanceScore: 0.4 },
      ],
      message: 'The model ranked the index 2 of 2 documents.',
    },
  ],
  ({ name, ranking, message }) =>
    test(`a model that ${name} fails the call, and the store gets no write`, async () => {
      // Arrange
      const memory = new MemoryModelCacheStore();
      const writes: ReadonlyMap<string, Uint8Array>[] = [];
      const cached = wrapRerankingModel({
        model: new MockRerankingModelV4({
          doRerank: async () => ({ ranking }),
        }),
        middleware: rerankingCacheMiddleware({
          store: {
            get: (keys) => memory.get(keys),
            set: (entries) => {
              writes.push(entries);
              return memory.set(entries);
            },
          },
        }),
      });

      // Act
      const call = rerank({ model: cached, query: 'q', documents: ['a', 'b'] });

      // Assert
      await assert.rejects(
        call,
        (error) => Error.isError(error) && error.message === message,
      );
      assert.deepEqual(writes, []);
    }),
);

test('response, provider metadata and warnings come from the miss call, and a full hit has none', async () => {
  // Arrange
  const model = new MockRerankingModelV4({
    doRerank: async ({ documents }) => ({
      ranking: documents.values.map((_, index) => ({
        index,
        relevanceScore: 1 - index / 10,
      })),
      response: { id: `response ${documents.values.join()}` },
      providerMetadata: { mock: { request: documents.values.join() } },
      warnings: [
        { type: 'other', message: `reranked ${documents.values.join()}` },
      ],
    }),
  });
  const cached = wrapRerankingModel({
    model,
    middleware: rerankingCacheMiddleware({
      store: new MemoryModelCacheStore(),
    }),
  });
  await rerank({ model: cached, query: 'q', documents: ['a'] });

  // Act
  const partial = await cached.doRerank({
    query: 'q',
    documents: { type: 'text', values: ['a', 'b'] },
  });
  const full = await cached.doRerank({
    query: 'q',
    documents: { type: 'text', values: ['b', 'a'] },
  });

  // Assert
  assert.deepEqual(partial.response, { id: 'response b' });
  assert.deepEqual(partial.providerMetadata, { mock: { request: 'b' } });
  assert.deepEqual(partial.warnings, [
    { type: 'other', message: 'reranked b' },
  ]);
  assert.deepEqual(Object.keys(full), ['ranking']);
});

test('a model error reaches the caller and stores nothing, so the next call asks the model again', async () => {
  // Arrange
  const failure = new Error('the provider is down');
  let calls = 0;
  const cached = wrapRerankingModel({
    model: new MockRerankingModelV4({
      doRerank: async () => {
        calls += 1;
        if (calls === 1) throw failure;
        return { ranking: [{ index: 0, relevanceScore: 0.5 }] };
      },
    }),
    middleware: rerankingCacheMiddleware({
      store: new MemoryModelCacheStore(),
    }),
  });

  // Act
  const failed = rerank({
    model: cached,
    query: 'q',
    documents: ['a'],
    maxRetries: 0,
  });

  // Assert
  await assert.rejects(failed, (error) => error === failure);
  const { ranking } = await rerank({
    model: cached,
    query: 'q',
    documents: ['a'],
  });
  assert.deepEqual(
    ranking.map(({ score }) => score),
    [0.5],
  );
  assert.equal(calls, 2);
});

test('the store gets the abort signal of the call on its get and its set', async () => {
  // Arrange
  const memory = new MemoryModelCacheStore();
  const signals: (AbortSignal | undefined)[] = [];
  const store: ModelCacheStore = {
    get: (keys, options) => {
      signals.push(options?.signal);
      return memory.get(keys);
    },
    set: (entries, options) => {
      signals.push(options?.signal);
      return memory.set(entries);
    },
  };
  const cached = wrapRerankingModel({
    model: reranker({ a: 0.5 }).model,
    middleware: rerankingCacheMiddleware({ store }),
  });
  const controller = new AbortController();

  // Act
  await rerank({
    model: cached,
    query: 'q',
    documents: ['a'],
    abortSignal: controller.signal,
  });

  // Assert
  assert.deepEqual(signals, [controller.signal, controller.signal]);
});

test('a stored value that is not one float64 fails the call with an error that names its key', async () => {
  // Arrange
  const { model, calls } = reranker({ a: 0.5 });
  const cached = wrapRerankingModel({
    model,
    middleware: rerankingCacheMiddleware({
      store: {
        get: async (keys) =>
          new Map(keys.map((key) => [key, new Uint8Array(16)])),
        set: () => Promise.resolve(),
      },
    }),
  });

  // Act
  const call = rerank({ model: cached, query: 'q', documents: ['a'] });

  // Assert
  await assert.rejects(
    call,
    (error) =>
      Error.isError(error) &&
      /^The stored value of the key [0-9a-f]{64} does not decode\.$/.test(
        error.message,
      ),
  );
  assert.equal(calls.length, 0);
});

test('a middleware before the cache transforms the query first, so two instructions over one model and one store keep their scores apart', async () => {
  // Arrange
  const store = new MemoryModelCacheStore();
  const { model, calls } = reranker({ a: 0.5 });
  const instructed = (instruction: string) =>
    wrapRerankingModel({
      model,
      middleware: [
        {
          specificationVersion: 'v4',
          transformParams: async ({ params }) => ({
            ...params,
            query: `${instruction}${params.query}`,
          }),
        },
        rerankingCacheMiddleware({ store }),
      ],
    });
  await rerank({ model: instructed('plain: '), query: 'q', documents: ['a'] });

  // Act
  await rerank({
    model: instructed('backlog: '),
    query: 'q',
    documents: ['a'],
  });
  await rerank({ model: instructed('plain: '), query: 'q', documents: ['a'] });

  // Assert
  assert.deepEqual(
    calls.map(({ query }) => query),
    ['plain: q', 'backlog: q'],
  );
});

test('the wrapped model takes its model id and provider from the options, else from the middleware, else from the model', () => {
  // Arrange
  const { model } = reranker({});
  const renaming = {
    specificationVersion: 'v4',
    overrideModelId: ({ model: inner }) => `${inner.modelId}-renamed`,
    overrideProvider: ({ model: inner }) => `${inner.provider}-renamed`,
  } as const satisfies Parameters<typeof wrapRerankingModel>[0]['middleware'];

  // Act
  const plain = wrapRerankingModel({ model, middleware: [] });
  const overridden = wrapRerankingModel({ model, middleware: renaming });
  const named = wrapRerankingModel({
    model,
    middleware: renaming,
    modelId: 'named',
    providerId: 'named-provider',
  });

  // Assert
  assert.deepEqual(
    [plain, overridden, named].map(({ provider, modelId }) => [
      provider,
      modelId,
    ]),
    [
      ['test-provider', 'test-reranker'],
      ['test-provider-renamed', 'test-reranker-renamed'],
      ['named-provider', 'named'],
    ],
  );
});
