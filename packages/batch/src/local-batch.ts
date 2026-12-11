import { ErrGroup } from '@zukhruf/async';

import { BatchDefaults } from './batch-defaults.ts';
import { BatchPrices } from './batch-prices.ts';
import type {
  Batch,
  BatchOptions,
  BatchResult,
  LanguageModelProvider,
  ProviderOptions,
} from './batch.ts';
import { LocalCall } from './local-call.ts';

// Sends each request as its own generateText call through the provider, at
// most concurrency at once, for a provider that has no batch API
// (OpenRouter): full price, no wait. Each result comes as soon as its call
// ends, in the shape a provider batch gives it, with its cost at the standard
// price, so either batch replaces the other. A request with no model or
// providerOptions takes the batch's, as in a provider batch. An AI SDK error
// of one call is that request's failed result; any other error, such as an
// UnknownPriceError for a model that genai-prices has no price for, stops the
// batch.
export class LocalBatch implements Batch {
  readonly #provider: LanguageModelProvider;
  readonly #defaults: BatchDefaults;
  readonly #prices = new BatchPrices({});
  readonly #concurrency: number;

  constructor({
    provider,
    concurrency,
    ...defaults
  }: {
    readonly provider: LanguageModelProvider;
    readonly model: string;
    readonly providerOptions?: ProviderOptions;
    readonly concurrency: number;
  }) {
    this.#provider = provider;
    this.#defaults = new BatchDefaults(defaults);
    this.#concurrency = concurrency;
  }

  send({ requests, output, signal }: BatchOptions): AsyncIterable<BatchResult> {
    return new ReadableStream<BatchResult>({
      start: (controller) => {
        ErrGroup.map(
          requests,
          { limit: this.#concurrency, signal },
          async (request, groupSignal) => {
            const call = new LocalCall({
              provider: this.#provider,
              prices: this.#prices,
              request: this.#defaults.request(request),
              output,
              signal: groupSignal,
            });
            controller.enqueue(await call.result());
          },
        ).then(
          () => controller.close(),
          (error: unknown) => controller.error(error),
        );
      },
    });
  }
}
