import type { BatchRequest, ModelRequest, ProviderOptions } from './batch.ts';

// The model and provider options of a batch, which a request may replace
// with its own (ADR 0007). Both batches fill each request here, so a provider
// batch hashes and starts the same request that a local batch sends to
// generateText. A request's providerOptions replace the batch's whole, with
// no deep merge: a merge would send settings that neither side wrote down.
export class BatchDefaults {
  readonly #model: string;
  readonly #providerOptions: ProviderOptions | undefined;

  constructor({
    model,
    providerOptions,
  }: {
    readonly model: string;
    readonly providerOptions?: ProviderOptions;
  }) {
    this.#model = model;
    this.#providerOptions = providerOptions;
  }

  // The spread keeps the request's own keys in their place, so a request
  // that names its model and providerOptions hashes as it did before.
  request(request: BatchRequest): ModelRequest {
    const providerOptions = request.providerOptions ?? this.#providerOptions;
    return {
      ...request,
      model: request.model ?? this.#model,
      ...(providerOptions === undefined ? {} : { providerOptions }),
    };
  }
}
