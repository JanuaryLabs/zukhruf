import type { ModelPriceCalculationResult } from '@pydantic/genai-prices';
import type { LanguageModelUsage } from 'ai';

import type {
  BatchEstimate,
  BatchOptions,
  ModelRequest,
  TokenCounter,
} from './batch.ts';
import { leaving } from './leaving.ts';
import type { ModelPrices } from './model-prices.ts';

// A filled request, and the provider id and model id that its price is
// looked up under.
export type PricedRequest = {
  readonly request: ModelRequest;
  readonly provider: string;
  readonly model: string;
};

const free: ModelPriceCalculationResult = {
  input_price: 0,
  output_price: 0,
  total_price: 0,
};

// The counted variant of an estimate.
export type Counted = Extract<BatchEstimate, { readonly status: 'counted' }>;

// The estimate of a send that pays for no request (ADR 0008, ADR 0010).
export function freeEstimate({
  requests,
  attempts,
}: {
  readonly requests: number;
  readonly attempts: number;
}): Counted {
  return {
    status: 'counted',
    requests,
    inputTokens: 0,
    maxOutputTokens: 0,
    attempts,
    cost: { low: free, high: free },
  };
}

// The estimate of both batches once a counter is given (ADR 0010): the
// counter counts each priced request, which is priced at its counted input
// with no output (low) and with its max output (high), at the batch's own
// price; the batch's estimate is their sum. requests is the number of
// requests that the send takes, priced or not, in one attempt.
export async function countedEstimate({
  counter,
  prices,
  requests,
  priced,
  output,
  signal,
}: {
  readonly counter: TokenCounter;
  readonly prices: ModelPrices;
  readonly requests: number;
  readonly priced: readonly PricedRequest[];
  readonly output: BatchOptions['output'];
  readonly signal: AbortSignal | undefined;
}): Promise<Counted> {
  if (priced.length === 0) return freeEstimate({ requests, attempts: 1 });
  let counts: Awaited<ReturnType<TokenCounter['count']>>;
  try {
    counts = await counter.count({
      requests: priced.map(({ request }) => request),
      output,
      signal,
    });
  } catch (error) {
    // A counter throws the AI SDK's errors, which hold the request (ADR 0015).
    throw leaving(error, signal);
  }
  let inputTokens = 0;
  let maxOutputTokens = 0;
  let low = free;
  let high = free;
  for (const { request, provider, model } of priced) {
    const count = counts.get(request.id);
    if (count === undefined)
      throw new TypeError(
        `The token counter gave no count for request ${request.id}`,
      );
    inputTokens += count.inputTokens;
    maxOutputTokens += count.maxOutputTokens;
    const cost = (outputTokens: number) =>
      prices.cost({
        provider,
        model,
        usage: usage(count.inputTokens, outputTokens),
      });
    low = sum(low, cost(0));
    high = sum(high, cost(count.maxOutputTokens));
  }
  return {
    status: 'counted',
    requests,
    inputTokens,
    maxOutputTokens,
    attempts: 1,
    cost: { low, high },
  };
}

// Which cache reads a send will hit is not known before it, so every input
// token is priced at the uncached rate, the higher one.
function usage(inputTokens: number, outputTokens: number): LanguageModelUsage {
  return {
    inputTokens,
    inputTokenDetails: {
      noCacheTokens: inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    outputTokens,
    outputTokenDetails: { textTokens: outputTokens, reasoningTokens: 0 },
    totalTokens: inputTokens + outputTokens,
  };
}

export function sum(
  a: ModelPriceCalculationResult,
  b: ModelPriceCalculationResult,
): ModelPriceCalculationResult {
  return {
    input_price: a.input_price + b.input_price,
    output_price: a.output_price + b.output_price,
    total_price: a.total_price + b.total_price,
  };
}
