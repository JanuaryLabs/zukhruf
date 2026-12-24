import { AISDKError } from 'ai';

import { ErrGroup } from '@zukhruf/async';

import { BatchDefaults } from './batch-defaults.ts';
import {
  type PricedRequest,
  countedEstimate,
  freeEstimate,
} from './batch-estimates.ts';
import type {
  Batch,
  BatchEstimate,
  BatchOptions,
  BatchResult,
  LanguageModelProvider,
  ModelRequest,
  ProviderOptions,
  TokenCounter,
} from './batch.ts';
import { leaving } from './leaving.ts';
import { LocalCall } from './local-call.ts';
import { ModelPrices, noUsage } from './model-prices.ts';

// Sends each request as its own generateText call through the provider, at
// most concurrency at once, for a provider that has no batch API
// (OpenRouter): full price, no wait. Each result comes as soon as its call
// ends, in the shape a provider batch gives it, with its cost at the standard
// price, so either batch replaces the other. A request with no model or
// providerOptions takes the batch's, as in a provider batch. An AI SDK error
// of one call is that request's failed result; any other error, such as an
// UnknownPriceError for a model that genai-prices has no price for, stops the
// batch, and leaves as every error of the package does (ADR 0015). counter,
// when given, counts the requests for an estimate before a send (ADR 0010).
export class LocalBatch implements Batch {
  readonly #provider: LanguageModelProvider;
  readonly #counter: TokenCounter | undefined;
  readonly #defaults: BatchDefaults;
  readonly #prices = new ModelPrices({});
  readonly #concurrency: number;

  constructor({
    provider,
    counter,
    concurrency,
    ...defaults
  }: {
    readonly provider: LanguageModelProvider;
    readonly counter?: TokenCounter;
    readonly model: string;
    readonly providerOptions?: ProviderOptions;
    readonly concurrency: number;
  }) {
    this.#provider = provider;
    this.#counter = counter;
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
          (error: unknown) => controller.error(leaving(error, signal)),
        );
      },
    });
  }

  // What send would pay for the same options, before it pays (ADR 0010): the
  // same filled requests and price lookup as each call, then their count. A
  // local batch saves no state, so it never resumes.
  async estimate({
    requests,
    output,
    signal,
  }: BatchOptions): Promise<BatchEstimate> {
    // An empty send makes no call (ADR 0008).
    if (requests.length === 0)
      return freeEstimate({ requests: 0, attempts: 0 });
    const priced = requests.flatMap((request) =>
      this.#priced(this.#defaults.request(request)),
    );
    if (this.#counter === undefined)
      return { status: 'uncounted', requests: requests.length, attempts: 1 };
    return countedEstimate({
      counter: this.#counter,
      prices: this.#prices,
      requests: requests.length,
      priced,
      output,
      signal,
    });
  }

  // The request with the price of its language model, looked up at zero usage
  // as LocalCall does before its call. A model that the provider does not
  // have (NoSuchModelError) is a failed result of send, which costs nothing
  // (ADR 0003), so it is not priced.
  #priced(request: ModelRequest): readonly PricedRequest[] {
    let model: ReturnType<LanguageModelProvider['languageModel']>;
    try {
      model = this.#provider.languageModel(request.model);
    } catch (error) {
      if (!AISDKError.isInstance(error)) throw error;
      return [];
    }
    this.#prices.cost({
      provider: model.provider,
      model: model.modelId,
      usage: noUsage,
    });
    return [{ request, provider: model.provider, model: model.modelId }];
  }
}
