import type { EmbeddingModelV4Middleware } from '@ai-sdk/provider';

import type { RerankingModelMiddleware } from './reranking.ts';

/**
 * Puts the instruction before each text that the model embeds, as an
 * instruction-tuned model asks (docs/adr/0014).
 */
export function embeddingInstructionMiddleware({
  instruction,
}: {
  readonly instruction: string;
}): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({
      ...params,
      values: params.values.map((value) => `${instruction}${value}`),
    }),
  };
}

/** Puts the instruction before the query that the model reranks with. */
export function rerankingInstructionMiddleware({
  instruction,
}: {
  readonly instruction: string;
}): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({
      ...params,
      query: `${instruction}${params.query}`,
    }),
  };
}
