import assert from 'node:assert/strict';
import { test } from 'node:test';

import { embedMany, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4 } from 'ai/test';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

import { ModelCacheStore, embeddingCacheMiddleware } from './index.ts';

// A real embedding model cannot run in CI. The AI SDK's own mock model stands
// in for it at the provider boundary: it gives the vector that the test names
// for each text, fails on a text the test did not name, and records each call.
function model(
  vectors: Record<string, readonly number[]>,
  identity: { provider?: string; modelId?: string } = {},
): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    provider: identity.provider ?? 'test-provider',
    modelId: identity.modelId ?? 'test-model',
    maxEmbeddingsPerCall: 100,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((text) => {
        const vector = vectors[text];
        if (vector === undefined)
          throw new Error(`The test names no vector for ${text}`);
        return [...vector];
      }),
      usage: { tokens: values.length * 10 },
      warnings: [],
    }),
  });
}

function embedded(fake: MockEmbeddingModelV4): string[][] {
  return fake.doEmbedCalls.map(({ values }) => values);
}

test('a call whose texts all hit makes no model call', async () => {
  // Arrange
  const fake = model({ a: [1, 0], b: [0, 1] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await embedMany({ model: cached, values: ['a', 'b'] });

  // Act
  const { embeddings } = await embedMany({ model: cached, values: ['b', 'a'] });

  // Assert
  assert.deepEqual(embedded(fake), [['a', 'b']]);
  assert.deepEqual(embeddings, [
    [0, 1],
    [1, 0],
  ]);
});

test('a partial hit calls the model once with only the misses, each distinct miss once', async () => {
  // Arrange
  const fake = model({ a: [1, 0], b: [0, 1], c: [1, 1], d: [2, 2] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await embedMany({ model: cached, values: ['a', 'b'] });

  // Act
  await embedMany({ model: cached, values: ['a', 'c', 'b', 'c', 'd'] });

  // Assert
  assert.deepEqual(embedded(fake), [
    ['a', 'b'],
    ['c', 'd'],
  ]);
});

test('the answer follows the order of the texts, duplicates included', async () => {
  // Arrange
  const fake = model({ a: [1, 0], b: [0, 1], c: [1, 1] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await embedMany({ model: cached, values: ['b'] });

  // Act
  const { embeddings } = await embedMany({
    model: cached,
    values: ['c', 'b', 'a', 'c', 'b'],
  });

  // Assert
  assert.deepEqual(embeddings, [
    [1, 1],
    [0, 1],
    [1, 0],
    [1, 1],
    [0, 1],
  ]);
});

test('a hit from a SQLite store gives exactly the numbers that the model gave', async () => {
  // Arrange
  const numbers = [
    0.1,
    1 / 3,
    -1e-300,
    123456.789,
    -0,
    Infinity,
    -Infinity,
    5e-324,
    NaN,
  ];
  const fake = model({ a: numbers });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await embedMany({ model: cached, values: ['a'] });

  // Act
  const { embeddings } = await embedMany({ model: cached, values: ['a'] });

  // Assert
  assert.deepEqual(embedded(fake), [['a']]);
  assert.deepEqual(embeddings, [numbers]);
});

test('another model id, provider, provider options or dimensions is a miss', async () => {
  // Arrange
  const store = new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
    table: 'model_cache',
  });
  const first = model({ a: [1, 0] });
  const otherModel = model({ a: [2, 0] }, { modelId: 'other-model' });
  const otherProvider = model({ a: [3, 0] }, { provider: 'other-provider' });
  const wrap = (fake: MockEmbeddingModelV4) =>
    wrapEmbeddingModel({
      model: fake,
      middleware: embeddingCacheMiddleware({ store }),
    });
  await embedMany({ model: wrap(first), values: ['a'] });

  // Act
  const byModel = await embedMany({ model: wrap(otherModel), values: ['a'] });
  const byProvider = await embedMany({
    model: wrap(otherProvider),
    values: ['a'],
  });
  const byOptions = await embedMany({
    model: wrap(first),
    values: ['a'],
    providerOptions: { 'test-provider': { prompt: 'query' } },
  });
  const byDimensions = await embedMany({
    model: wrap(first),
    values: ['a'],
    dimensions: 2,
  });

  // Assert
  assert.deepEqual(
    [byModel, byProvider, byOptions, byDimensions].map(
      ({ embeddings }) => embeddings,
    ),
    [[[2, 0]], [[3, 0]], [[1, 0]], [[1, 0]]],
  );
  assert.deepEqual(embedded(otherModel), [['a']]);
  assert.deepEqual(embedded(otherProvider), [['a']]);
  assert.deepEqual(embedded(first), [['a'], ['a'], ['a']]);
});

test('the miss call carries the abort signal, headers, provider options and dimensions of the call', async () => {
  // Arrange
  const fake = model({ a: [1, 0], b: [0, 1] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  const providerOptions = { 'test-provider': { prompt: 'document' } };
  await embedMany({
    model: cached,
    values: ['a'],
    providerOptions,
    dimensions: 2,
  });
  const controller = new AbortController();

  // Act
  await embedMany({
    model: cached,
    values: ['a', 'b'],
    abortSignal: controller.signal,
    headers: { 'x-tenant': 'acme' },
    providerOptions,
    dimensions: 2,
  });

  // Assert
  const call = fake.doEmbedCalls[1];
  assert.deepEqual(call?.values, ['b']);
  assert.equal(call?.abortSignal, controller.signal);
  assert.equal(call?.headers?.['x-tenant'], 'acme');
  assert.deepEqual(call?.providerOptions, providerOptions);
  assert.equal(call?.dimensions, 2);
});

test('usage counts the tokens of the miss call only, and a full hit reports 0 tokens', async () => {
  // Arrange
  const fake = model({ a: [1, 0], b: [0, 1], c: [1, 1] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await embedMany({ model: cached, values: ['a'] });

  // Act
  const partial = await embedMany({ model: cached, values: ['a', 'b', 'c'] });
  const full = await embedMany({ model: cached, values: ['c', 'a'] });

  // Assert
  assert.deepEqual([partial.usage.tokens, full.usage.tokens], [20, 0]);
});

test('response, provider metadata and warnings come from the miss call', async () => {
  // Arrange
  const fake = new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 100,
    doEmbed: async ({ values }) => ({
      embeddings: values.map(() => [1, 0]),
      response: { headers: { 'x-request': values.join() }, body: { values } },
      providerMetadata: { mock: { request: values.join() } },
      warnings: [{ type: 'other', message: `embedded ${values.join()}` }],
    }),
  });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });
  await embedMany({ model: cached, values: ['a'] });

  // Act
  const { responses, providerMetadata, warnings } = await embedMany({
    model: cached,
    values: ['a', 'b'],
  });

  // Assert
  assert.deepEqual(responses, [
    { headers: { 'x-request': 'b' }, body: { values: ['b'] } },
  ]);
  assert.deepEqual(providerMetadata, { mock: { request: 'b' } });
  assert.deepEqual(warnings, [{ type: 'other', message: 'embedded b' }]);
});

test('a model error reaches the caller and stores nothing, so the next call asks the model again', async () => {
  // Arrange
  const failure = new Error('the provider is down');
  const fake = new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 100,
    doEmbed: async () => {
      if (fake.doEmbedCalls.length === 1) throw failure;
      return { embeddings: [[1, 0]], warnings: [] };
    },
  });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), {
        table: 'model_cache',
      }),
    }),
  });

  // Act
  const failed = embedMany({ model: cached, values: ['a'] });

  // Assert
  await assert.rejects(failed, (error) => error === failure);
  const { embeddings } = await embedMany({ model: cached, values: ['a'] });
  assert.deepEqual(embeddings, [[1, 0]]);
  assert.deepEqual(embedded(fake), [['a'], ['a']]);
});

test('an error of store.get reaches the caller', async () => {
  // Arrange
  const failure = new Error('the cache table is locked');
  const cached = wrapEmbeddingModel({
    model: model({ a: [1, 0] }),
    middleware: embeddingCacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async get(): Promise<ReadonlyMap<string, Uint8Array>> {
          throw failure;
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });

  // Act
  const call = embedMany({ model: cached, values: ['a'] });

  // Assert
  await assert.rejects(call, (error) => error === failure);
});

test('an error of store.set reaches the caller', async () => {
  // Arrange
  const failure = new Error('the disk is full');
  const cached = wrapEmbeddingModel({
    model: model({ a: [1, 0] }),
    middleware: embeddingCacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async set(): Promise<void> {
          throw failure;
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });

  // Act
  const call = embedMany({ model: cached, values: ['a'] });

  // Assert
  await assert.rejects(call, (error) => error === failure);
});

test('a model that answers another number of vectors than the misses is refused, and the store gets no write', async () => {
  // Arrange
  const writes: ReadonlyMap<string, Uint8Array>[] = [];
  const cached = wrapEmbeddingModel({
    model: new MockEmbeddingModelV4({
      maxEmbeddingsPerCall: 100,
      doEmbed: async () => ({ embeddings: [[1, 0]], warnings: [] }),
    }),
    middleware: embeddingCacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async set(
          entries: ReadonlyMap<string, Uint8Array>,
        ): Promise<void> {
          writes.push(entries);
          await super.set(entries);
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });

  // Act
  const call = embedMany({ model: cached, values: ['a', 'b'] });

  // Assert
  await assert.rejects(
    call,
    (error) =>
      Error.isError(error) &&
      error.message === 'The model gave 1 vectors for 2 texts.',
  );
  assert.deepEqual(writes, []);
});

test('the store gets the abort signal of the call on its get and its set', async () => {
  // Arrange
  const signals: (AbortSignal | undefined)[] = [];
  const cached = wrapEmbeddingModel({
    model: model({ a: [1, 0] }),
    middleware: embeddingCacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async get(
          keys: readonly string[],
          options?: { readonly signal?: AbortSignal },
        ): Promise<ReadonlyMap<string, Uint8Array>> {
          signals.push(options?.signal);
          return super.get(keys);
        }

        override async set(
          entries: ReadonlyMap<string, Uint8Array>,
          options?: { readonly signal?: AbortSignal },
        ): Promise<void> {
          signals.push(options?.signal);
          await super.set(entries);
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });
  const controller = new AbortController();

  // Act
  await embedMany({
    model: cached,
    values: ['a'],
    abortSignal: controller.signal,
  });

  // Assert
  assert.deepEqual(signals, [controller.signal, controller.signal]);
});

test('a stored value that is not whole float64 numbers fails the call with an error that names its key', async () => {
  // Arrange
  const fake = model({ a: [1, 0] });
  const cached = wrapEmbeddingModel({
    model: fake,
    middleware: embeddingCacheMiddleware({
      store: new (class extends ModelCacheStore {
        override async get(
          keys: readonly string[],
        ): Promise<ReadonlyMap<string, Uint8Array>> {
          return new Map(keys.map((key) => [key, new Uint8Array([1, 2, 3])]));
        }
      })(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }),
    }),
  });

  // Act
  const call = embedMany({ model: cached, values: ['a'] });

  // Assert
  await assert.rejects(
    call,
    (error) =>
      Error.isError(error) &&
      /^The stored value of the key [0-9a-f]{64} does not decode\.$/.test(
        error.message,
      ),
  );
  assert.equal(fake.doEmbedCalls.length, 0);
});
