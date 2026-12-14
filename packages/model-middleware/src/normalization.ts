import type { EmbeddingModelV4Middleware } from '@ai-sdk/provider';

/**
 * Divides each vector of the model by its Euclidean norm, in float64, so each
 * vector has unit length and a dot product is its cosine similarity. A vector
 * of zeros has no direction, so it throws.
 */
export function embeddingNormalizationMiddleware(): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    async wrapEmbed({ doEmbed }) {
      const result = await doEmbed();
      return {
        ...result,
        embeddings: result.embeddings.map((vector, index) => {
          const norm = Math.hypot(...vector);
          if (norm === 0)
            throw new Error(
              `The model gave the vector ${index} of zeros, which has no unit vector.`,
            );
          return vector.map((value) => value / norm);
        }),
      };
    },
  };
}
