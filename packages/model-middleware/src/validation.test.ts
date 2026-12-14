import assert from 'node:assert/strict';

import { embedMany, rerank, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4, MockRerankingModelV4 } from 'ai/test';

import { test } from '@zukhruf/parameterized-test';

import {
  embeddingValidationMiddleware,
  rerankingValidationMiddleware,
  wrapRerankingModel,
} from './index.ts';

// The model gives the vectors of the row for any texts, as a broken provider
// would.
function embedding(vectors: number[][]) {
  return wrapEmbeddingModel({
    model: new MockEmbeddingModelV4({
      maxEmbeddingsPerCall: 100,
      doEmbed: async () => ({ embeddings: vectors, warnings: [] }),
    }),
    middleware: embeddingValidationMiddleware(),
  });
}

void test.each(
  [
    {
      name: 'a number that is not a number',
      vectors: [
        [1, 2],
        [3, Number.NaN],
      ],
      dimensions: undefined,
      error: /the vector 1 with a number that is not finite/,
    },
    {
      name: 'an infinite number',
      vectors: [[Number.POSITIVE_INFINITY, 0]],
      dimensions: undefined,
      error: /the vector 0 with a number that is not finite/,
    },
    {
      name: 'two widths in one call',
      vectors: [[1, 2], [3]],
      dimensions: undefined,
      error: /vectors of 2 and of 1 numbers in one call/,
    },
    {
      name: 'a width that is not the dimensions of the call',
      vectors: [[1, 2, 3]],
      dimensions: 2,
      error: /a vector of 3 numbers for a call that asks for 2/,
    },
  ],
  ({ name, vectors, dimensions, error }) =>
    test(`embeddingValidationMiddleware refuses ${name}`, async () => {
      // Arrange
      const model = embedding(vectors);

      // Act
      const call = embedMany({
        model,
        values: vectors.map((_, index) => `text ${index}`),
        maxRetries: 0,
        ...(dimensions !== undefined && { dimensions }),
      });

      // Assert
      await assert.rejects(call, error);
    }),
);

void test.each(
  [
    {
      name: 'vectors of one width',
      vectors: [
        [0.5, -1],
        [0, 2],
      ],
      dimensions: undefined,
    },
    {
      name: 'vectors of the width that the call asks for',
      vectors: [[1, 2, 3]],
      dimensions: 3,
    },
  ],
  ({ name, vectors, dimensions }) =>
    test(`embeddingValidationMiddleware gives ${name} as the model gave them`, async () => {
      // Arrange
      const model = embedding(vectors);

      // Act
      const { embeddings } = await embedMany({
        model,
        values: vectors.map((_, index) => `text ${index}`),
        ...(dimensions !== undefined && { dimensions }),
      });

      // Assert
      assert.deepEqual(embeddings, vectors);
    }),
);

// The model gives the ranking of the row for any documents, as a broken
// provider would.
function reranking(ranking: { index: number; relevanceScore: number }[]) {
  return wrapRerankingModel({
    model: new MockRerankingModelV4({ doRerank: async () => ({ ranking }) }),
    middleware: rerankingValidationMiddleware(),
  });
}

void test.each(
  [
    {
      name: 'a score that is not a number',
      ranking: [
        { index: 0, relevanceScore: 0.5 },
        { index: 1, relevanceScore: Number.NaN },
      ],
      error: /the document 1 the score NaN, which is not finite/,
    },
    {
      name: 'an infinite score',
      ranking: [{ index: 0, relevanceScore: Number.NEGATIVE_INFINITY }],
      error: /the document 0 the score -Infinity, which is not finite/,
    },
    {
      name: 'a document ranked twice',
      ranking: [
        { index: 1, relevanceScore: 0.9 },
        { index: 1, relevanceScore: 0.1 },
      ],
      error: /ranked the document 1 twice/,
    },
  ],
  ({ name, ranking, error }) =>
    test(`rerankingValidationMiddleware refuses ${name}`, async () => {
      // Arrange
      const model = reranking(ranking);

      // Act
      const call = rerank({
        model,
        query: 'q',
        documents: ['a', 'b'],
        maxRetries: 0,
      });

      // Assert
      await assert.rejects(call, error);
    }),
);

test('rerankingValidationMiddleware gives a valid ranking as the model gave it', async () => {
  // Arrange
  const model = reranking([
    { index: 1, relevanceScore: 0.9 },
    { index: 0, relevanceScore: -0.2 },
  ]);

  // Act
  const { ranking } = await rerank({
    model,
    query: 'q',
    documents: ['a', 'b'],
  });

  // Assert
  assert.deepEqual(
    ranking.map(({ originalIndex, score }) => [originalIndex, score]),
    [
      [1, 0.9],
      [0, -0.2],
    ],
  );
});
