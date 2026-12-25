import type {
  EmbeddingModelV4Middleware,
  LanguageModelV4Message,
  LanguageModelV4Middleware,
} from '@ai-sdk/provider';

import type { RerankingModelMiddleware } from './reranking.ts';

/** A system message of a language model call. */
export type SystemMessage = Extract<LanguageModelV4Message, { role: 'system' }>;

/**
 * Puts the instructions, as system messages, before every message of each
 * call, also of a call that has its own system message, which stays after
 * them. `defaultInstructionsMiddleware` of the AI SDK adds its messages only
 * to a call that has none (docs/adr/0028).
 */
export function instructionMiddleware({
  instructions,
}: {
  readonly instructions:
    string | SystemMessage | readonly [SystemMessage, ...SystemMessage[]];
}): LanguageModelV4Middleware {
  const messages: readonly SystemMessage[] =
    typeof instructions === 'string'
      ? [{ role: 'system', content: instructions }]
      : 'role' in instructions
        ? [instructions]
        : instructions;
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => ({
      ...params,
      prompt: [...messages, ...params.prompt],
    }),
  };
}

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
