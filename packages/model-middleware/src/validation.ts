import type { EmbeddingModelV4Middleware } from '@ai-sdk/provider';

import type { RerankingModelMiddleware } from './reranking.ts';

/**
 * Throws when a vector of the model holds a number that is not finite, when
 * two vectors of one call differ in width, or when a vector's width is not the
 * `dimensions` that the call asks for. `embed` and `embedMany` check the count
 * of the vectors themselves.
 */
export function embeddingValidationMiddleware(): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    async wrapEmbed({ doEmbed, params }) {
      const result = await doEmbed();
      const width = params.dimensions ?? result.embeddings[0]?.length;
      for (const [index, vector] of result.embeddings.entries()) {
        if (vector.length !== width)
          throw new Error(
            params.dimensions === undefined
              ? `The model gave vectors of ${String(width)} and of ${vector.length} numbers in one call.`
              : `The model gave a vector of ${vector.length} numbers for a call that asks for ${String(width)}.`,
          );
        if (!vector.every(Number.isFinite))
          throw new Error(
            `The model gave the vector ${index} with a number that is not finite.`,
          );
      }
      return result;
    },
  };
}

/**
 * Throws when the model gives a score that is not finite, or ranks a document
 * twice. `rerank` checks that each index is in range itself.
 */
export function rerankingValidationMiddleware(): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    async wrapRerank({ doRerank }) {
      const result = await doRerank();
      const ranked = new Set<number>();
      for (const { index, relevanceScore } of result.ranking) {
        if (!Number.isFinite(relevanceScore))
          throw new Error(
            `The model gave the document ${index} the score ${relevanceScore}, which is not finite.`,
          );
        if (ranked.has(index))
          throw new Error(`The model ranked the document ${index} twice.`);
        ranked.add(index);
      }
      return result;
    },
  };
}
