import type { LanguageModelUsage } from 'ai';

import type { Cost } from './batch.ts';
import type { ModelPrices } from './model-prices.ts';

// The cost of a reply that came, for both batches. The reply is paid, so a
// usage with no price is its costError and never an error of the send.
export function replyCost(
  prices: ModelPrices,
  call: {
    readonly provider: string;
    readonly model: string;
    readonly usage: LanguageModelUsage;
  },
): Cost {
  // genai-prices prices a missing count as 0 tokens, which reads as free. The
  // AI SDK leaves a count undefined when the provider did not report it
  // (LanguageModelUsage).
  if (
    call.usage.inputTokens === undefined ||
    call.usage.outputTokens === undefined
  )
    return {
      costError: {
        message:
          'The usage has no count of the input tokens or of the output tokens',
        type: 'Error',
      },
    };
  try {
    return { cost: prices.cost(call) };
  } catch (error) {
    // genai-prices throws a plain Error with no code for a usage that it
    // refuses, such as more cached input tokens than input tokens.
    if (!Error.isError(error)) throw error;
    return { costError: { message: error.message, type: error.name } };
  }
}
