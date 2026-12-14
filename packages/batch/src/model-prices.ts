import {
  type ModelPriceCalculationResult,
  type PriceContext,
  type Usage,
  calcPrice,
} from '@pydantic/genai-prices';
import type { EmbeddingModelUsage, LanguageModelUsage } from 'ai';

import { UnknownPriceError } from './unknown-price-error.ts';

// The usage of a request that has not run: its cost is the lookup of its
// model's price, and nothing more.
export const noUsage: LanguageModelUsage = {
  inputTokens: 0,
  inputTokenDetails: {
    noCacheTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  },
  outputTokens: 0,
  outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
  totalTokens: 0,
};

// The cost of one call, from genai-prices, at the price of a way of travel:
// the batch price ({ processing: 'batch' }) for a provider batch, the
// standard price ({}) for a local batch or a call outside a batch. The usage
// is the AI SDK's own, of a language model or of an embedding model.
export class ModelPrices {
  readonly #context: PriceContext;

  constructor(context: PriceContext) {
    this.#context = context;
  }

  cost({
    provider,
    model,
    usage,
  }: {
    readonly provider: string;
    readonly model: string;
    readonly usage: LanguageModelUsage | EmbeddingModelUsage;
  }): ModelPriceCalculationResult {
    // The AI SDK names a provider `anthropic.batch` or `anthropic.messages`,
    // and takes the part before the first `.` as the provider's own id (`ai`
    // 7.1.3 dist/index.js:9053, `batchApi.provider.split(".")[0]`).
    const providerId = provider.replace(/\..*$/su, '');
    const calculation = calcPrice(tokens(usage), model, {
      providerId,
      priceContext: this.#context,
    });
    if (calculation === null)
      throw new UnknownPriceError({ provider: providerId, model });
    const { input_price, output_price, total_price } = calculation;
    return { input_price, output_price, total_price };
  }
}

function tokens(usage: LanguageModelUsage | EmbeddingModelUsage): Usage {
  // An embedding's tokens are all input: genai-prices prices an embedding
  // model by its input tokens alone.
  if ('tokens' in usage) return { input_tokens: usage.tokens };
  // The AI SDK's inputTokens already count the cache reads and writes
  // (@ai-sdk/anthropic convertAnthropicUsage: `total: inputTokens +
  // cacheCreationTokens + cacheReadTokens`), as genai-prices' input_tokens
  // do.
  return {
    input_tokens: usage.inputTokens,
    cache_read_tokens: usage.inputTokenDetails.cacheReadTokens,
    cache_write_tokens: usage.inputTokenDetails.cacheWriteTokens,
    output_tokens: usage.outputTokens,
  };
}
