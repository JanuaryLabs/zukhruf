import {
  type ModelPriceCalculationResult,
  type PriceContext,
  calcPrice,
} from '@pydantic/genai-prices';
import type { LanguageModelUsage } from 'ai';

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

// The cost of one reply, from genai-prices, at the price of the batch's way
// of travel: the batch price ({ processing: 'batch' }) for a provider batch,
// the standard price ({}) for a local batch. Both batches price here.
export class BatchPrices {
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
    readonly usage: LanguageModelUsage;
  }): ModelPriceCalculationResult {
    // The AI SDK names a provider `anthropic.batch` or `anthropic.messages`,
    // and takes the part before the first `.` as the provider's own id (`ai`
    // 7.1.3 dist/index.js:9053, `batchApi.provider.split(".")[0]`).
    const providerId = provider.replace(/\..*$/su, '');
    // The AI SDK's inputTokens already count the cache reads and writes
    // (@ai-sdk/anthropic convertAnthropicUsage: `total: inputTokens +
    // cacheCreationTokens + cacheReadTokens`), as genai-prices' input_tokens
    // do.
    const calculation = calcPrice(
      {
        input_tokens: usage.inputTokens,
        cache_read_tokens: usage.inputTokenDetails.cacheReadTokens,
        cache_write_tokens: usage.inputTokenDetails.cacheWriteTokens,
        output_tokens: usage.outputTokens,
      },
      model,
      { providerId, priceContext: this.#context },
    );
    if (calculation === null)
      throw new UnknownPriceError({ provider: providerId, model });
    const { input_price, output_price, total_price } = calculation;
    return { input_price, output_price, total_price };
  }
}
