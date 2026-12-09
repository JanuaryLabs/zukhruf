import { ErrGroup } from '@zukhruf/async';

import type {
  Batch,
  BatchOptions,
  BatchResult,
  LanguageModelProvider,
} from './batch.ts';
import { LocalCall } from './local-call.ts';

// Sends each request as its own generateText call through the provider, at
// most concurrency at once, for a provider that has no batch API (OpenRouter,
// a local model server): full price, no wait. Each result comes as soon as
// its call ends, in the shape a provider batch gives it, so either batch
// replaces the other. An AI SDK error of one call is that request's failed
// result; any other error stops the batch.
export class LocalBatch implements Batch {
  readonly #provider: LanguageModelProvider;
  readonly #concurrency: number;

  constructor({
    provider,
    concurrency,
  }: {
    readonly provider: LanguageModelProvider;
    readonly concurrency: number;
  }) {
    this.#provider = provider;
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
              request,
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
