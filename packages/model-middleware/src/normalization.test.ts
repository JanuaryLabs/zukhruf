import assert from 'node:assert/strict';
import { test } from 'node:test';

import { embedMany, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4 } from 'ai/test';

import { embeddingNormalizationMiddleware } from './index.ts';

function model(vectors: number[][]) {
  return wrapEmbeddingModel({
    model: new MockEmbeddingModelV4({
      maxEmbeddingsPerCall: 100,
      doEmbed: async () => ({ embeddings: vectors, warnings: [] }),
    }),
    middleware: embeddingNormalizationMiddleware(),
  });
}

test('embeddingNormalizationMiddleware gives each vector divided by its Euclidean norm', async () => {
  // Arrange
  const normalized = model([
    [3, 4],
    [0, -2, 0],
    [0.6, 0.8],
  ]);

  // Act
  const { embeddings } = await embedMany({
    model: normalized,
    values: ['a', 'b', 'c'],
  });

  // Assert
  assert.deepEqual(embeddings, [
    [3 / 5, 4 / 5],
    [0, -1, 0],
    [0.6, 0.8],
  ]);
});

test('embeddingNormalizationMiddleware gives the unit vector of a vector whose squares overflow float64', async () => {
  // Arrange
  const normalized = model([[3e200, 4e200]]);

  // Act
  const { embeddings } = await embedMany({ model: normalized, values: ['a'] });

  // Assert: a sum of the squares would be Infinity and give zeros.
  const [vector] = embeddings;
  assert.equal(vector?.length, 2);
  const errors = [0.6, 0.8].map((expected, index) =>
    Math.abs((vector[index] ?? Number.NaN) - expected),
  );
  assert.ok(
    errors.every((error) => error < 1e-15),
    vector.join(', '),
  );
});

test('embeddingNormalizationMiddleware refuses a vector of zeros, which has no direction', async () => {
  // Arrange
  const normalized = model([
    [1, 0],
    [0, 0],
  ]);

  // Act
  const call = embedMany({
    model: normalized,
    values: ['a', 'b'],
    maxRetries: 0,
  });

  // Assert
  await assert.rejects(call, /the vector 1 of zeros/);
});
