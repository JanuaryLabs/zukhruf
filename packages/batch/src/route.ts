import type { Experimental_BatchProvider } from 'ai';

import { BatchDefaults } from './batch-defaults.ts';
import type {
  BatchRequest,
  ModelRequest,
  ProviderOptions,
  TokenCounter,
} from './batch.ts';

// The batch API of a provider, as anthropic.experimental_batch() gives it,
// and not the provider whose batch API startBatch would look up.
export type BatchApi = Extract<
  Experimental_BatchProvider,
  { doStartBatch: unknown }
>;

// One way a provider batch can run its requests: a batch API, the model that
// a request without its own goes to and that model's provider options (ADR
// 0007), and the counter of the API's own token count (ADR 0010). api is
// always given: startBatch with no provider sends to the Vercel AI Gateway.
// Its provider id names the provider that a result is priced for. A route
// with no counter cannot be estimated, and one with no providerOptions sends
// a request with none of its own without any. providerOptions is public as the
// model is: a caller that records what a route sends, such as a request hash,
// reads it without sending a request.
export class Route {
  readonly api: BatchApi;
  readonly model: string;
  readonly providerOptions: ProviderOptions | undefined;
  readonly counter: TokenCounter | undefined;
  readonly #defaults: BatchDefaults;

  constructor({
    api,
    model,
    providerOptions,
    counter,
  }: {
    readonly api: BatchApi;
    readonly model: string;
    readonly providerOptions?: ProviderOptions;
    readonly counter?: TokenCounter;
  }) {
    this.api = api;
    this.model = model;
    this.providerOptions = providerOptions;
    this.counter = counter;
    this.#defaults = new BatchDefaults({
      model,
      ...(providerOptions === undefined ? {} : { providerOptions }),
    });
  }

  // The request as this route sends it: with the route's model and provider
  // options, where the request has none of its own.
  request(request: BatchRequest): ModelRequest {
    return this.#defaults.request(request);
  }
}
