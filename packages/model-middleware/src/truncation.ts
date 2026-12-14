import type { EmbeddingModelV4Middleware } from '@ai-sdk/provider';

import type { DecisionModelMiddleware } from './decision.ts';
import type { RerankingModelMiddleware } from './reranking.ts';

// Graphemes, so a cut never splits an emoji or a letter from its accent.
const graphemes = new Intl.Segmenter();

function cut(text: string, maxGraphemes: number): string {
  return Iterator.from(graphemes.segment(text))
    .take(maxGraphemes)
    .map(({ segment }) => segment)
    .toArray()
    .join('');
}

/** Cuts each text that the model embeds to its first `maxGraphemes` graphemes. */
export function embeddingTruncationMiddleware({
  maxGraphemes,
}: {
  readonly maxGraphemes: number;
}): EmbeddingModelV4Middleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({
      ...params,
      values: params.values.map((value) => cut(value, maxGraphemes)),
    }),
  };
}

/**
 * Cuts each text document to its first `maxGraphemes` graphemes. An object
 * document and the query reach the model whole.
 */
export function rerankingTruncationMiddleware({
  maxGraphemes,
}: {
  readonly maxGraphemes: number;
}): RerankingModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) =>
      params.documents.type === 'text'
        ? {
            ...params,
            documents: {
              type: 'text',
              values: params.documents.values.map((value) =>
                cut(value, maxGraphemes),
              ),
            },
          }
        : params,
  };
}

/**
 * Cuts each text part of the state to its first `maxGraphemes` graphemes. A
 * file part, a JSON part and the questions reach the model whole.
 */
export function decisionTruncationMiddleware({
  maxGraphemes,
}: {
  readonly maxGraphemes: number;
}): DecisionModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({
      ...params,
      state: params.state.map((part) =>
        part.type === 'text'
          ? { ...part, text: cut(part.text, maxGraphemes) }
          : part,
      ),
    }),
  };
}
