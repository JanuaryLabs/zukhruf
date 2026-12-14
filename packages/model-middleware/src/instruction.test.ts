import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RerankingModelV4CallOptions } from '@ai-sdk/provider';
import { embedMany, rerank, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4, MockRerankingModelV4 } from 'ai/test';

import {
  MemoryModelCacheStore,
  embeddingCacheMiddleware,
  embeddingInstructionMiddleware,
  rerankingCacheMiddleware,
  rerankingInstructionMiddleware,
  wrapRerankingModel,
} from './index.ts';

// A real model cannot run in CI. The AI SDK's mock models stand in for one at
// the provider boundary and record what each call sent.
function embeddingModel(): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 100,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((value) => [value.length]),
      warnings: [],
    }),
  });
}

function rerankingModel(): {
  model: MockRerankingModelV4;
  calls: RerankingModelV4CallOptions[];
} {
  const calls: RerankingModelV4CallOptions[] = [];
  const model = new MockRerankingModelV4({
    doRerank: async (options) => {
      calls.push(options);
      return {
        ranking: options.documents.values.map((_, index) => ({
          index,
          relevanceScore: options.query.length,
        })),
      };
    },
  });
  return { model, calls };
}

test('embeddingInstructionMiddleware puts the instruction before each text that reaches the model', async () => {
  // Arrange
  const inner = embeddingModel();
  const model = wrapEmbeddingModel({
    model: inner,
    middleware: embeddingInstructionMiddleware({ instruction: 'query: ' }),
  });

  // Act
  await embedMany({ model, values: ['a', 'b c'] });

  // Assert
  assert.deepEqual(
    inner.doEmbedCalls.map(({ values }) => values),
    [['query: a', 'query: b c']],
  );
});

test('embeddingInstructionMiddleware before the cache puts the instruction in the key, so two instructions over one store keep their vectors apart', async () => {
  // Arrange
  const inner = embeddingModel();
  const store = new MemoryModelCacheStore();
  const instructed = (instruction: string) =>
    wrapEmbeddingModel({
      model: inner,
      middleware: [
        embeddingInstructionMiddleware({ instruction }),
        embeddingCacheMiddleware({ store }),
      ],
    });
  await embedMany({ model: instructed('query: '), values: ['a'] });

  // Act
  const { embeddings } = await embedMany({
    model: instructed('passage: '),
    values: ['a'],
  });

  // Assert
  assert.deepEqual(
    inner.doEmbedCalls.map(({ values }) => values),
    [['query: a'], ['passage: a']],
  );
  assert.deepEqual(embeddings, [['passage: a'.length]]);
});

test('rerankingInstructionMiddleware puts the instruction before the query and leaves the documents whole', async () => {
  // Arrange
  const { model: inner, calls } = rerankingModel();
  const model = wrapRerankingModel({
    model: inner,
    middleware: rerankingInstructionMiddleware({ instruction: 'Find bugs: ' }),
  });

  // Act
  await rerank({ model, query: 'crash', documents: ['a', 'b'] });

  // Assert
  assert.deepEqual(
    calls.map(({ query, documents }) => [query, documents.values]),
    [['Find bugs: crash', ['a', 'b']]],
  );
});

test('rerankingInstructionMiddleware before the cache puts the instruction in the key, so two instructions over one store keep their scores apart', async () => {
  // Arrange
  const { model: inner, calls } = rerankingModel();
  const store = new MemoryModelCacheStore();
  const instructed = (instruction: string) =>
    wrapRerankingModel({
      model: inner,
      middleware: [
        rerankingInstructionMiddleware({ instruction }),
        rerankingCacheMiddleware({ store }),
      ],
    });
  await rerank({ model: instructed('A: '), query: 'q', documents: ['d'] });

  // Act
  const { ranking } = await rerank({
    model: instructed('Longer: '),
    query: 'q',
    documents: ['d'],
  });

  // Assert
  assert.deepEqual(
    calls.map(({ query }) => query),
    ['A: q', 'Longer: q'],
  );
  assert.deepEqual(
    ranking.map(({ score }) => score),
    ['Longer: q'.length],
  );
});
