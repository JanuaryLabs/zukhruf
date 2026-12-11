// genai-prices has no price for a request's provider and model, so its
// results would carry no cost. Send to a priced model, or move to a newer
// genai-prices.
export class UnknownPriceError extends Error {
  readonly provider: string;
  readonly model: string;

  constructor({
    provider,
    model,
  }: {
    readonly provider: string;
    readonly model: string;
  }) {
    super(`genai-prices has no price for the model ${model} of ${provider}`);
    this.name = 'UnknownPriceError';
    this.provider = provider;
    this.model = model;
  }
}
